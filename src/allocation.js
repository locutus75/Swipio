/**
 * Decides who gets which item once a collection's timer has expired.
 *
 * - Items that are the same product (same `group`, e.g. three separate "Dopper" items) are
 *   treated as one product with their quantities added up: first everyone who wants the
 *   product gets one, and nobody gets a second while someone else who wants it has none.
 *   Items without a group are each their own product.
 * - Balancing: if someone has 2+ fewer items than someone else, the items are reshuffled where
 *   possible: they take an item they liked from someone, who gets another item they liked from
 *   someone else, and so on, until a person with more items gives one up. Everyone else keeps
 *   the same number. Repeated until no such reshuffle exists. Picked-up (`fixed`) items stay put.
 * - Leftovers: units of a product that nobody without one wants go to people who liked those
 *   items and already have one of the product (fewest items first, then a seeded draw).
 *   Nobody gets the same item twice.
 * - A product liked by no more people than its quantity goes to everyone who liked it.
 * - A contested product (more likers than units) is handed out fairly: likers who have
 *   received the fewest items so far go first. Among those, whoever liked the fewest items
 *   goes first, so liking a few popular things doesn't put you behind someone who liked
 *   everything. Remaining ties are broken by a seeded shuffle so results are reproducible.
 * - Contested products are processed from least to most contested, so that a person
 *   winning a hotly contested product does not also hoover up the easier ones.
 * - `fixed` allocations (e.g. items already picked up when an admin redoes the allocation)
 *   stay as they are: they use up units and count towards each person's total, and only
 *   the new allocations are returned.
 *
 * @param {{items: {id:number, quantity:number, group?:string}[], likes: {itemId:number, userId:number}[], seed: string|number, fixed?: {itemId:number, userId:number}[]}} input
 * @returns {{itemId:number, userId:number}[]}
 */
export function allocate({ items, likes, seed, fixed = [] }) {
  const rand = mulberry32(hashString(String(seed)));
  const itemById = new Map(items.map((i) => [i.id, i]));
  const groupOf = (item) => (item.group ? `g:${item.group}` : `i:${item.id}`);

  // One entry per product, holding its items in id order.
  const products = new Map();
  for (const item of [...items].sort((a, b) => a.id - b.id)) {
    const key = groupOf(item);
    if (!products.has(key)) products.set(key, { key, items: [], firstId: item.id });
    products.get(key).items.push(item);
  }

  const remaining = new Map(items.map((i) => [i.id, Math.max(0, Math.floor(i.quantity))]));
  const counts = new Map(); // userId -> items received
  const has = new Map(); // product key -> Set of userIds that already have one
  const hasProduct = (key) => has.get(key) || has.set(key, new Set()).get(key);
  const seen = new Set(); // `${itemId}:${userId}` already held
  const groupCount = new Map(); // `${productKey}:${userId}` -> how many of that product they hold
  for (const { itemId, userId } of fixed) {
    const item = itemById.get(itemId);
    if (!item || seen.has(`${itemId}:${userId}`)) continue;
    seen.add(`${itemId}:${userId}`);
    remaining.set(itemId, Math.max(0, remaining.get(itemId) - 1));
    hasProduct(groupOf(item)).add(userId);
    groupCount.set(`${groupOf(item)}:${userId}`, (groupCount.get(`${groupOf(item)}:${userId}`) || 0) + 1);
    counts.set(userId, (counts.get(userId) || 0) + 1);
  }

  // Who liked which items of each product (in order of liking).
  const likedItems = new Map(); // `${key}:${userId}` -> [itemIds]
  const likersOf = new Map(); // key -> [userIds]
  for (const { itemId, userId } of likes) {
    const item = itemById.get(itemId);
    if (!item) continue;
    const key = groupOf(item);
    if (!likersOf.has(key)) likersOf.set(key, []);
    if (!likersOf.get(key).includes(userId)) likersOf.get(key).push(userId);
    const k = `${key}:${userId}`;
    if (!likedItems.has(k)) likedItems.set(k, []);
    if (!likedItems.get(k).includes(itemId)) likedItems.get(k).push(itemId);
  }

  // How many items each person liked: in a tie, whoever liked fewer goes first.
  const likeCount = new Map();
  for (const k of new Set(likes.filter((l) => itemById.has(l.itemId)).map((l) => `${l.itemId}:${l.userId}`))) {
    const userId = Number(k.split(':')[1]);
    likeCount.set(userId, (likeCount.get(userId) || 0) + 1);
  }
  const fewestFirst = (a, b) => (counts.get(a) || 0) - (counts.get(b) || 0) || (likeCount.get(a) || 0) - (likeCount.get(b) || 0);

  const result = [];
  /** Gives each winner one concrete item of the product, preferring an item they liked. */
  const giveProduct = (product, winners) => {
    // People who liked fewer of the product's items choose first, so everyone can get one they liked.
    const ordered = [...winners].sort(
      (a, b) => likedItems.get(`${product.key}:${a}`).length - likedItems.get(`${product.key}:${b}`).length
    );
    for (const userId of ordered) {
      const liked = likedItems.get(`${product.key}:${userId}`);
      const item =
        product.items.find((i) => liked.includes(i.id) && remaining.get(i.id) > 0) ||
        product.items.find((i) => remaining.get(i.id) > 0);
      if (!item) continue;
      give(item, userId);
    }
  };
  const give = (item, userId) => {
    remaining.set(item.id, remaining.get(item.id) - 1);
    hasProduct(groupOf(item)).add(userId);
    groupCount.set(`${groupOf(item)}:${userId}`, (groupCount.get(`${groupOf(item)}:${userId}`) || 0) + 1);
    counts.set(userId, (counts.get(userId) || 0) + 1);
    seen.add(`${item.id}:${userId}`);
    result.push({ itemId: item.id, userId });
  };

  const contested = [];
  for (const product of products.values()) {
    const already = hasProduct(product.key);
    const likers = (likersOf.get(product.key) || []).filter((u) => !already.has(u));
    const qty = product.items.reduce((n, i) => n + remaining.get(i.id), 0);
    if (likers.length <= qty) giveProduct(product, likers);
    else if (qty > 0) contested.push({ product, likers, qty });
  }

  contested.sort(
    (a, b) => a.likers.length / a.qty - b.likers.length / b.qty || a.product.firstId - b.product.firstId
  );

  for (const { product, likers, qty } of contested) {
    const pool = shuffle([...likers].sort((a, b) => a - b), rand);
    // Array#sort is stable, so the shuffle decides among equal counts.
    pool.sort(fewestFirst);
    giveProduct(product, pool.slice(0, qty));
  }

  makeRebalancer({ items, likes, itemById, groupOf, result, counts, remaining, seen, groupCount, rand, fewestFirst })();

  // Leftovers: everyone who wanted a product now has one (or it ran out). Units that are still
  // free go to people who liked that very item, even if they already have one of the product,
  // since nobody else wants them. One unit at a time, to whoever has the fewest items, so
  // several people wanting more share fairly. Nobody gets the same item twice.
  const likersOfItem = new Map(); // itemId -> [userIds]
  for (const { itemId, userId } of likes) {
    if (!itemById.has(itemId)) continue;
    if (!likersOfItem.has(itemId)) likersOfItem.set(itemId, []);
    if (!likersOfItem.get(itemId).includes(userId)) likersOfItem.get(itemId).push(userId);
  }
  const tieBreak = new Map(shuffle([...new Set(likes.map((l) => l.userId))].sort((a, b) => a - b), rand).map((u, i) => [u, i]));
  for (let progress = true; progress; ) {
    progress = false;
    for (const product of products.values()) {
      for (const item of product.items) {
        if (remaining.get(item.id) <= 0) continue;
        const candidates = (likersOfItem.get(item.id) || []).filter((u) => !seen.has(`${item.id}:${u}`));
        if (!candidates.length) continue;
        candidates.sort((a, b) => (counts.get(a) || 0) - (counts.get(b) || 0) || tieBreak.get(a) - tieBreak.get(b));
        give(item, candidates[0]);
        progress = true;
      }
    }
  }

  return result;
}

/**
 * Reshuffles allocations so that nobody has 2+ fewer items than someone else when a chain of
 * swaps can fix it (see the comment on `allocate`). Works on the state inside `allocate`.
 */
function makeRebalancer({ items, likes, itemById, groupOf, result, counts, remaining, seen, groupCount, rand, fewestFirst }) {
  const liked = new Set();
  const likedBy = new Map(); // userId -> [itemIds]
  for (const { itemId, userId } of likes) {
    if (!itemById.has(itemId) || liked.has(`${itemId}:${userId}`)) continue;
    liked.add(`${itemId}:${userId}`);
    if (!likedBy.has(userId)) likedBy.set(userId, []);
    likedBy.get(userId).push(itemId);
  }
  const people = shuffle([...likedBy.keys()].sort((a, b) => a - b), rand); // seeded tie-break
  const gKey = (item, u) => `${groupOf(item)}:${u}`;
  // Someone can take an item they liked, don't have, and of a product they don't have yet.
  const canTake = (u, item) => liked.has(`${item.id}:${u}`) && !seen.has(`${item.id}:${u}`) && !(groupCount.get(gKey(item, u)) > 0);

  const move = (entry, to) => {
    const item = itemById.get(entry.itemId);
    const from = entry.userId;
    seen.delete(`${item.id}:${from}`);
    seen.add(`${item.id}:${to}`);
    groupCount.set(gKey(item, from), groupCount.get(gKey(item, from)) - 1);
    groupCount.set(gKey(item, to), (groupCount.get(gKey(item, to)) || 0) + 1);
    counts.set(from, counts.get(from) - 1);
    counts.set(to, (counts.get(to) || 0) + 1);
    entry.userId = to;
  };

  const holders = new Map(); // itemId -> movable allocation entries (moving changes only their userId)
  const index = (entry) => {
    if (!holders.has(entry.itemId)) holders.set(entry.itemId, []);
    holders.get(entry.itemId).push(entry);
  };
  result.forEach(index);

  /** Finds and applies one chain that gives `poor` one more item. */
  function improve(poor) {
    const c = counts.get(poor) || 0;
    const via = new Map([[poor, null]]); // person -> { taker, entry }: taker takes entry from person
    const unwind = (person) => {
      while (via.get(person)) {
        const { taker, entry } = via.get(person);
        move(entry, taker);
        person = taker;
      }
    };
    const queue = [poor];
    while (queue.length) {
      const taker = queue.shift();
      for (const itemId of likedBy.get(taker) || []) {
        const item = itemById.get(itemId);
        if (!canTake(taker, item)) continue;
        if (remaining.get(itemId) > 0) {
          // A free unit: the chain ends here and nobody loses anything.
          remaining.set(itemId, remaining.get(itemId) - 1);
          const entry = { itemId, userId: taker };
          result.push(entry);
          index(entry);
          seen.add(`${itemId}:${taker}`);
          groupCount.set(gKey(item, taker), (groupCount.get(gKey(item, taker)) || 0) + 1);
          counts.set(taker, (counts.get(taker) || 0) + 1);
          unwind(taker);
          return true;
        }
        for (const entry of holders.get(itemId) || []) {
          const owner = entry.userId;
          if (via.has(owner)) continue;
          via.set(owner, { taker, entry });
          if ((counts.get(owner) || 0) >= c + 2) {
            unwind(owner);
            return true;
          }
          queue.push(owner);
        }
      }
    }
    return false;
  }

  return function rebalance() {
    for (let changed = true; changed; ) {
      changed = false;
      const poorestFirst = [...people].sort(fewestFirst);
      for (const person of poorestFirst) {
        if (improve(person)) {
          changed = true;
          break;
        }
      }
    }
  };
}

/** Items count as the same product when their names match, ignoring case and extra spaces. */
export function productKey(title) {
  return String(title || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function shuffle(arr, rand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}


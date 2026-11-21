import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from '../src/allocation.js';

const byItem = (result) => {
  const map = {};
  for (const { itemId, userId } of result) (map[itemId] ||= []).push(userId);
  return map;
};

test('uncontested items go to everyone who liked them', () => {
  const result = allocate({
    items: [{ id: 1, quantity: 1 }, { id: 2, quantity: 3 }],
    likes: [
      { itemId: 1, userId: 10 },
      { itemId: 2, userId: 10 },
      { itemId: 2, userId: 11 },
    ],
    seed: 'x',
  });
  assert.deepEqual(byItem(result), { 1: [10], 2: [10, 11] });
});

test('never hands out more units than available', () => {
  const likes = [];
  for (let u = 1; u <= 20; u++) likes.push({ itemId: 1, userId: u }, { itemId: 2, userId: u });
  const result = allocate({ items: [{ id: 1, quantity: 3 }, { id: 2, quantity: 1 }], likes, seed: 1 });
  const map = byItem(result);
  assert.equal(map[1].length, 3);
  assert.equal(map[2].length, 1);
  assert.equal(new Set(map[1]).size, 3);
});

test('contested items favour people with fewer items', () => {
  // User 1 already gets item 1 uncontested, so item 2 should go to user 2.
  const result = allocate({
    items: [{ id: 1, quantity: 1 }, { id: 2, quantity: 1 }],
    likes: [
      { itemId: 1, userId: 1 },
      { itemId: 2, userId: 1 },
      { itemId: 2, userId: 2 },
    ],
    seed: 'any',
  });
  assert.deepEqual(byItem(result), { 1: [1], 2: [2] });
});

test('spreads contested items evenly', () => {
  const items = [1, 2, 3, 4].map((id) => ({ id, quantity: 1 }));
  const likes = [];
  for (const { id } of items) for (const u of [1, 2]) likes.push({ itemId: id, userId: u });
  const counts = {};
  for (const { userId } of allocate({ items, likes, seed: 42 })) counts[userId] = (counts[userId] || 0) + 1;
  assert.deepEqual(counts, { 1: 2, 2: 2 });
});

test('is deterministic for the same seed', () => {
  const items = [{ id: 1, quantity: 1 }];
  const likes = [1, 2, 3, 4, 5].map((u) => ({ itemId: 1, userId: u }));
  const a = allocate({ items, likes, seed: 'same' });
  const b = allocate({ items, likes, seed: 'same' });
  assert.deepEqual(a, b);
});

test('fixed allocations keep their units and count towards fairness', () => {
  const items = [{ id: 1, quantity: 1 }, { id: 2, quantity: 2 }];
  const likes = [
    { itemId: 1, userId: 1 },
    { itemId: 1, userId: 2 },
    { itemId: 2, userId: 1 },
    { itemId: 2, userId: 2 },
    { itemId: 2, userId: 3 },
  ];
  // User 1 already picked up item 1, and one unit of item 2 went to user 3.
  const fixed = [{ itemId: 1, userId: 1 }, { itemId: 2, userId: 3 }];
  const result = allocate({ items, likes, seed: 'x', fixed });
  // Item 1 has no units left. Item 2 has one left; user 2 has nothing yet, so it goes to them.
  assert.deepEqual(result, [{ itemId: 2, userId: 2 }]);
});

test('a different seed can change who wins a tie', () => {
  const items = [{ id: 1, quantity: 1 }];
  const likes = [1, 2, 3, 4, 5, 6, 7, 8].map((u) => ({ itemId: 1, userId: u }));
  const winners = new Set();
  for (let round = 0; round < 20; round++) winners.add(allocate({ items, likes, seed: `1:0:${round}` })[0].userId);
  assert.ok(winners.size > 1, 'redoing with a new round should be able to pick someone else');
});

test('a product entered as separate items: one each first, leftovers to whoever still wants them', () => {
  // Three separate "Dopper" items, one unit each. Anna likes all three; Bob likes one.
  const items = [1, 2, 3].map((id) => ({ id, quantity: 1, group: 'dopper' }));
  const likes = [
    { itemId: 1, userId: 1 },
    { itemId: 2, userId: 1 },
    { itemId: 3, userId: 1 },
    { itemId: 2, userId: 2 },
  ];
  const result = allocate({ items, likes, seed: 's' });
  const perUser = {};
  for (const { userId } of result) perUser[userId] = (perUser[userId] || 0) + 1;
  // Bob gets the one he liked; nobody else wants the other two, so Anna gets both
  assert.deepEqual(perUser, { 1: 2, 2: 1 });
  assert.equal(result.find((r) => r.userId === 2).itemId, 2);
  assert.deepEqual(result.filter((r) => r.userId === 1).map((r) => r.itemId).sort(), [1, 3]);
});

test('leftovers of a product are shared fairly among people who want more', () => {
  // Five Doppers; Anna and Bob like all of them, Cy likes one.
  const items = [1, 2, 3, 4, 5].map((id) => ({ id, quantity: 1, group: 'dopper' }));
  const likes = [];
  for (const u of [1, 2]) for (const id of [1, 2, 3, 4, 5]) likes.push({ itemId: id, userId: u });
  likes.push({ itemId: 5, userId: 3 });
  const result = allocate({ items, likes, seed: 'y' });
  const perUser = {};
  for (const { userId } of result) perUser[userId] = (perUser[userId] || 0) + 1;
  assert.equal(result.length, 5, 'all handed out');
  assert.equal(perUser[3], 1, 'Cy gets one');
  assert.deepEqual([perUser[1], perUser[2]].sort(), [2, 2], 'Anna and Bob share the rest');
  assert.equal(new Set(result.map((r) => r.itemId)).size, 5);
});

test('nobody gets the same item twice, even with units left over', () => {
  const items = [{ id: 1, quantity: 3 }];
  assert.deepEqual(allocate({ items, likes: [{ itemId: 1, userId: 1 }], seed: 'z' }), [{ itemId: 1, userId: 1 }]);
});

test('a product entered as separate items is shared out over the most people', () => {
  const items = [1, 2, 3].map((id) => ({ id, quantity: 1, group: 'dopper' }));
  const likes = [];
  for (let u = 1; u <= 5; u++) for (const id of [1, 2, 3]) likes.push({ itemId: id, userId: u });
  const result = allocate({ items, likes, seed: 'x' });
  assert.equal(result.length, 3);
  assert.equal(new Set(result.map((r) => r.userId)).size, 3, 'three different people');
  assert.equal(new Set(result.map((r) => r.itemId)).size, 3, 'each item used once');
});

test('someone who already has a product (picked up) only gets a second one if nobody else wants it', () => {
  const items = [{ id: 1, quantity: 1, group: 'dopper' }, { id: 2, quantity: 1, group: 'dopper' }];
  const likes = [{ itemId: 1, userId: 1 }, { itemId: 2, userId: 1 }];
  const fixed = [{ itemId: 1, userId: 1 }];
  assert.deepEqual(allocate({ items, likes: [...likes, { itemId: 2, userId: 2 }], seed: 'x', fixed }), [{ itemId: 2, userId: 2 }]);
  assert.deepEqual(allocate({ items, likes, seed: 'x', fixed }), [{ itemId: 2, userId: 1 }]);
});

test('reshuffles so that nobody ends up with 2 fewer items than needed', () => {
  // Anna likes the books (2) and the lamp (3), Bob the lamp and the plant (4), Cy only the books.
  // Without reshuffling, Anna could win both the books and the lamp, leaving Cy with nothing.
  const items = [1, 2, 3, 4].map((id) => ({ id, quantity: 1 }));
  const likes = [
    { itemId: 2, userId: 1 }, { itemId: 3, userId: 1 },
    { itemId: 3, userId: 2 }, { itemId: 4, userId: 2 },
    { itemId: 2, userId: 3 },
  ];
  for (let round = 0; round < 30; round++) {
    const result = allocate({ items, likes, seed: `fair:${round}` });
    const got = Object.fromEntries(result.map((r) => [r.itemId, r.userId]));
    assert.deepEqual(got, { 2: 3, 3: 1, 4: 2 }, `round ${round}: Cy books, Anna lamp, Bob plant`);
  }
});

test('picked-up items are never reshuffled', () => {
  const items = [{ id: 1, quantity: 1 }, { id: 2, quantity: 1 }];
  const likes = [{ itemId: 1, userId: 1 }, { itemId: 2, userId: 1 }, { itemId: 1, userId: 2 }];
  // Anna already picked up item 1, so Bob can't get it, even though that leaves him with nothing.
  const result = allocate({ items, likes, seed: 'x', fixed: [{ itemId: 1, userId: 1 }] });
  assert.deepEqual(result, [{ itemId: 2, userId: 1 }]);
});

test('the allocation is as even as possible (checked against every possible outcome)', () => {
  // Small random cases: compare with the best outcome found by trying all of them.
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let n = 0; n < 300; n++) {
    const people = 2 + Math.floor(random() * 3);
    const itemCount = 2 + Math.floor(random() * 5);
    const items = Array.from({ length: itemCount }, (_, i) => ({ id: i + 1, quantity: 1 }));
    const likes = [];
    for (let u = 1; u <= people; u++) for (const it of items) if (random() < 0.5) likes.push({ itemId: it.id, userId: u });
    const result = allocate({ items, likes, seed: `case${n}` });

    const sortedCounts = (assignment) => {
      const c = Array(people).fill(0);
      for (const u of assignment) if (u) c[u - 1]++;
      return c.sort((a, b) => a - b);
    };
    // Best: hand out as many as possible, and among those the most even (lexicographically largest).
    let best = null;
    const options = items.map((it) => [0, ...likes.filter((l) => l.itemId === it.id).map((l) => l.userId)]);
    const walk = (i, chosen) => {
      if (i === items.length) {
        const total = chosen.filter(Boolean).length;
        const counts = sortedCounts(chosen);
        // Even = the fewest anyone has is as high as possible, then the next fewest, and so on.
        const firstDiff = best ? counts.findIndex((v, k) => v !== best.counts[k]) : -1;
        const moreEven = best && firstDiff >= 0 && counts[firstDiff] > best.counts[firstDiff];
        if (!best || total > best.total || (total === best.total && moreEven)) best = { total, counts };
        return;
      }
      for (const u of options[i]) walk(i + 1, [...chosen, u]);
    };
    walk(0, []);
    const got = Array(items.length).fill(0);
    for (const r of result) got[r.itemId - 1] = r.userId;
    assert.equal(got.filter(Boolean).length, best.total, `case ${n}: everything wanted is handed out`);
    assert.deepEqual(sortedCounts(got), best.counts, `case ${n}: as even as possible`);
  }
});

test('in a tie, whoever liked fewer items goes first', () => {
  // Two items, three people: someone gets nothing. Anna only wants the lamp (1), Cy only the
  // vase (2), Bob wants both. Bob liked the most, so he is the one who misses out.
  const items = [{ id: 1, quantity: 1 }, { id: 2, quantity: 1 }];
  const likes = [
    { itemId: 1, userId: 1 },
    { itemId: 1, userId: 2 }, { itemId: 2, userId: 2 },
    { itemId: 2, userId: 3 },
  ];
  for (let round = 0; round < 30; round++) {
    const got = Object.fromEntries(allocate({ items, likes, seed: `tie:${round}` }).map((r) => [r.itemId, r.userId]));
    assert.deepEqual(got, { 1: 1, 2: 3 }, `round ${round}: Anna the lamp, Cy the vase`);
  }
});

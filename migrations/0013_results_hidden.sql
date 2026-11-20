-- Keep the outcome a surprise: while set, participants don't see what they were given.
ALTER TABLE collections ADD COLUMN results_hidden INTEGER NOT NULL DEFAULT 0;

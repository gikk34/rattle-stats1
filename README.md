# Rattle play counts

Counts how Rattle is played and shows the totals on a private page. It keeps one number per day and per kind of event,
and nothing about who played: no ids, names, words, scores, locations or IP addresses.

- `src/index.js`: receives counts at `/count` and shows the page at `/`, behind the password in `STATS_PASSWORD`.
- `public/try/`: a test copy of the game. Its counts are kept apart from real ones.

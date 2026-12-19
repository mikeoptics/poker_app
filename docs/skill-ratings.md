# STACKS skill ratings

STACKS calculates skill ratings from imported Redtooth historical tournament finishing positions. Redtooth is the source of truth; STACKS' own tournament roster and any legacy `skillHistory` data are not used to calculate ratings.

## Historical import

- The player's Redtooth membership ID is the identity key.
- The Redtooth player graph endpoint is queried across the available season/year combinations to identify seasons in which the player scored.
- For each active season, STACKS reads the Redtooth Tournament Director season-week list and opens the historical score page for each week.
- The selected finishing positions on those score pages are imported for all players in each tournament, so opponents are rated against the same field.
- Imported results are cached in venue state as `redtoothSkillImport`, tagged with their Redtooth source and import timestamp. The cache is refreshed at least every 24 hours when a matching Tournament Director session is available.
- Historical score-page access requires a valid Tournament Director login for the same venue. Without that session, profiles can use previously imported results but cannot initiate a new import.

The graph endpoint is used only to discover seasons with player activity. Weekly points are not used as a substitute for finishing positions.

## Model

- Each Redtooth-linked player has a Gaussian skill estimate: mean (mu) and uncertainty (sigma).
- New players start at mu 25 and sigma 25/3.
- The public rating is the conservative estimate mu - 3*sigma, floored at zero.
- Players remain provisional for their first four imported tournaments; five completed results clear the provisional label.
- Each result adds a small dynamics factor before the update, allowing skill estimates to move over time.

The update uses the standard TrueSkill truncated-Gaussian pairwise equations on adjacent finishing groups. The multi-player ranking is an approximation: adjacent finishing groups are treated as ranking factors and their updates are applied symmetrically from pre-tournament beliefs. It is not Microsoft's full factor-graph/expectation-propagation implementation.

Redtooth points, games, qualification and league standings are unchanged.
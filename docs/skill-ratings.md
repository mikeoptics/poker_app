# STACKS skill ratings

STACKS calculates ratings from imported Redtooth weekly points, converted into inferred tournament finishing positions. Redtooth's player graph endpoint is the source of weekly points. STACKS' own tournament roster and legacy `skillHistory` data are not used.

## Historical import

- Redtooth membership ID is the stable player identity.
- The player graph endpoint is queried across the available season/year combinations to identify active seasons.
- For each active season, STACKS reads the Tournament Director season-week list and opens each historical score page to identify the tournament roster.
- For every player in that roster, STACKS retrieves their Redtooth weekly graph points for that season.
- Players are ranked by points descending. Equal scores share the same competition rank: position = 1 + the number of players with a higher score. For example, if eight players score more than 10 points, every player on 10 points is joint 9th. The next distinct score receives the position after the tie (e.g. 12th).
- The inferred ranks and source points are cached in venue state as `redtoothSkillImport`. The cache refreshes at least every 24 hours when a matching Tournament Director session is available.
- Historical roster access requires a valid Tournament Director login for the same venue. Previously imported results remain available without a session.

These are inferred finishes from league points, not official Redtooth finishing positions. They are used consistently for the player profile and STACKS skill rating.

## Model

- Each Redtooth-linked player has a Gaussian skill estimate: mean (mu) and uncertainty (sigma).
- New players start at mu 25 and sigma 25/3.
- The public rating is the conservative estimate mu - 3*sigma, floored at zero.
- Players remain provisional for their first four imported tournaments; five completed results clear the provisional label.
- Each result adds a small dynamics factor before the update, allowing skill estimates to move over time.

The update uses standard TrueSkill truncated-Gaussian pairwise equations on adjacent inferred finishing groups. The multi-player ranking is an approximation: adjacent groups are treated as ranking factors and updates are applied symmetrically from pre-tournament beliefs. It is not Microsoft's full factor-graph/expectation-propagation implementation.

Redtooth league points, games, qualification and league standings are unchanged.
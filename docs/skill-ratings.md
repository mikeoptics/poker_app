# STACKS skill ratings and historical finishes

## Historical Redtooth finishes

Player profiles query Redtooth's `GetPlayerGraphData` endpoint for each year and season, using the player's Redtooth membership ID. Redtooth weekly points encode the finishing-place ladder:

| Weekly points | Inferred finish |
|---:|---:|
| 100 | 1st |
| 80 | 2nd |
| 70 | 3rd |
| 60 | 4th |
| 50 | 5th |
| 40 | 6th |
| 30 | 7th |
| 20 | 8th |
| 10 | 9th |

These are inferred finishes, not positions read from Redtooth's score editor.

## STACKS skill rating

The profile calculates ratings automatically. For each season in which the player scored, STACKS fetches that venue's league player list and retrieves the weekly graph for every listed player. It then ranks the full venue field for each week from the Redtooth points, with equal scores receiving equal positions.

The rating is venue-specific and uses stable Redtooth membership IDs. Guests and players without linked Redtooth IDs are excluded. The model uses Gaussian skill estimates (mean and uncertainty), with a conservative public score of mu - 3*sigma. Its multi-player update is an approximation using adjacent finishing groups, not Microsoft's full factor-graph/expectation-propagation implementation.

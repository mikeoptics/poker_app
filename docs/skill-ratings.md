# STACKS skill ratings and historical finishes

## Historical Redtooth finishes

Player profiles query Redtooth's `GetPlayerGraphData` endpoint directly for each year and season, using the player's Redtooth membership ID. No Tournament Director login, venue score pages, or player-roster import is required.

Redtooth weekly points encode the finishing-place ladder:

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

Players with the same points have the same finishing position. A zero-point week is treated as no recorded finish. The profile lists each scored week across the available seasons and years.

These are positions inferred from Redtooth's point ladder, not placements retrieved from the Tournament Director score editor.

## STACKS skill rating

TrueSkill requires the finishing order of the full field, not just one player's individual points graph. The player graph endpoint supplies only that player's weekly points. Consequently, this endpoint alone cannot produce a defensible multi-player TrueSkill update. The historical profile finishes are available independently; skill ratings should only be calculated when full-field results are available.

The existing rating model uses Gaussian skill estimates (mean and uncertainty), with a conservative public score of mu - 3*sigma. Its multi-player update is an approximation using adjacent finishing groups, not Microsoft's full factor-graph/expectation-propagation implementation.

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

## Venue skill rating

The venue rating is calculated from full weekly fields at the player's current venue. For each season in which the player scored, STACKS retrieves the venue league table and the weekly graphs for every listed player. Equal weekly point totals receive equal positions.

## STACKS Global Rating

The global rating uses the same TrueSkill-style model, but builds a single shared history from every venue registered in this STACKS installation where the player appears in a Redtooth season table. This calibrates players against a common pool rather than comparing independently calculated venue scores.

Each event is identified by venue ID, Redtooth year, season and week. That keeps separate venue tournaments separate while preventing a repeated venue/season/week record from being treated as a different event. Player identity is the stable Redtooth membership ID; guests and unlinked players are excluded.

The profile displays the global conservative rating, global position, number of tournaments and number of participating STACKS venues. This is global across venues onboarded to the same STACKS installation, not yet every venue in the entire Redtooth network. Venues not registered with STACKS are not discoverable from the current Redtooth interfaces used by the app.

## Rating model

Both ratings use Gaussian skill estimates (mean and uncertainty), with a conservative public score of `mu - 3*sigma`. The multi-player update is an approximation using adjacent finishing groups, not Microsoft's full factor-graph/expectation-propagation implementation. Ratings are recalculated from Redtooth history when a player profile is requested.

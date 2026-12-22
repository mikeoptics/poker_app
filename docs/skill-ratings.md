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

The global rating uses the same TrueSkill-style model, with a persistent network database populated by the backend scanner. The first directory discovery checks every four-digit Redtooth venue ID from `0000` through `9999`, validating venue pages before adding them to the directory. The scanner then reads each discovered venue's league table and the weekly player graphs for its linked membership IDs.

The network database stores venue records, player identities, venue memberships, season graphs, inferred weekly finishes, scan history and calculated ratings in the existing `.data/poker.sqlite` database. Player identity is the stable Redtooth membership ID; guests and unlinked players are excluded. Events remain separate by venue ID, year, season and week.

The Node backend starts the scanner on its first request. It resumes interrupted work from persisted progress, retries transient Redtooth failures, limits concurrent requests and runs a refresh every seven days. The venue directory is rediscovered every 30 days to detect newly added venues. Admin users can inspect progress and start a scan from `/admin`.

Global ratings are recalculated after a network scan and read from the database when a player profile is opened. Profile views no longer trigger a live scan of every locally registered venue.

**Initial-history limitation:** the first network scan imports the active Redtooth season. Earlier seasons are not automatically backfilled by this scanner, so global ratings build from the first completed network scan onwards. Previously collected network history is retained across later weekly updates.

## Rating model

Both ratings use Gaussian skill estimates (mean and uncertainty), with a conservative public score of `mu - 3*sigma`. The multi-player update is an approximation using adjacent finishing groups, not Microsoft's full factor-graph/expectation-propagation implementation. Ratings are recalculated from Redtooth history when a player profile is requested.


## Field-size-adjusted finishing weight

For known top-eight finishes, the position evidence multiplier is:

`0.05 + 3.95 × ((N - position) / (N - 1))²`

where `N` is the number of attendees. This replaces the old fixed position multipliers. Attendees outside the known top eight retain the conservative 0.05 evidence weight because their exact positions are unavailable.

## Recent form

Recent form is the average field-size-adjusted finishing score from events in the previous three calendar weeks. It is not the last three events attended: a result ages out of this signal after three weeks even if the player has not returned. Non-attendance is not recorded as a poor result. Recent form is exposed as a separate signal and is not added to established skill a second time. Older finishes remain in the established rating with the 26-week evidence half-life.

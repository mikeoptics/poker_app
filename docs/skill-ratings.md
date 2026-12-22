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

Both ratings use Gaussian skill estimates (mean and uncertainty), with a conservative public score of `mu - 2*sigma`. The multi-player update is an approximation using adjacent finishing groups, not Microsoft's full factor-graph/expectation-propagation implementation. Ratings are recalculated from Redtooth history when a player profile is requested.


## Field-size-adjusted finishing weight

For known top-eight finishes, the position evidence multiplier is:

`0.05 + 3.95 × ((N - position) / (N - 1))²`

where `N` is the number of attendees. This replaces the old fixed position multipliers. Attendees outside the known top eight retain the conservative 0.05 evidence weight because their exact positions are unavailable.

## Recent form

Recent skill is recalculated from results in the previous three calendar weeks using the same TrueSkill-style opponent comparisons, field-size adjustment and 26-week recency weighting as established skill. It starts from the same neutral prior, so both estimates use the same scale. The public score blends 70% established conservative skill with up to 30% recent conservative skill. The recent component is confidence-weighted by n/(n+2), where n is the number of recent tournaments, limiting the effect of a single result while allowing repeated results to influence the ranking progressively. Recent results are calculated separately and are not counted twice in established skill. They expire from the recent component after 21 days; non-attendance is not treated as a loss. Older finishes remain in established skill.


## MMark

MMark is displayed as the active leaderboard score; the TrueSkill calculation remains stored and available but is hidden from the admin leaderboard for now and is calculated independently from Redtooth weekly points. It uses every completed, imported venue week in the rolling 52-week window. For each week the player actually attended, that week's points are multiplied by 0.98 raised to the number of weeks old (a 2% compounded reduction per week). The weighted scores are added together and divided by the number of weeks the player actually played. Absences are not imputed and do not enter the denominator; weeks with no completed/imported result are excluded until data is available. This makes MMark an average of the player's own decayed weekly results, rather than a rolling three-week score or a cumulative attendance total. Provisional scores are pulled towards the leaderboard median in proportion to games played: one of the five games needed for an established score gives 20% of the distance from the median, two gives 40%, and so on. At five games the handicap disappears. This limits extreme scores from very small samples without applying a fixed deduction. Redtooth membership IDs are venue-specific, so scores are not merged across venues.

# STACKS skill ratings

STACKS maintains a venue-specific skill history independently of Redtooth league points.

## Model

- Each Redtooth-linked player has a Gaussian skill estimate: mean (mu) and uncertainty (sigma).
- New players start at mu 25 and sigma 25/3.
- The public rating is the conservative estimate mu - 3*sigma, floored at zero.
- Players remain provisional for their first four completed tournaments; five completed results clear the provisional label.
- Each completed tournament adds a small dynamics factor before the result update, allowing skill estimates to move over time.

The update uses the standard TrueSkill truncated-Gaussian pairwise equations on adjacent finishing groups. The multi-player ranking is an approximation: adjacent finishing groups are treated as ranking factors and their updates are applied symmetrically from pre-tournament beliefs. It is not Microsoft's full factor-graph/expectation-propagation implementation.

## Tournament lifecycle

Ratings update when a tournament is complete (one active champion remains, or all players have been eliminated), and only for players linked to a Redtooth membership ID. Guests and unlinked players are excluded because STACKS does not yet have a stable identity for them. Demo-mode results never count.

Completed placements are stored in venue state and ratings are rebuilt from the event history. This makes finishing-order corrections and restoring a player reversible without applying a result twice. Resetting a tournament starts a new event but retains the venue's rating history.

Redtooth points, games, qualification and standings are unchanged.

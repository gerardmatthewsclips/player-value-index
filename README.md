# Player Value Index

A stock market for football cards. Every morning, a free GitHub job updates three things:

- **Results, goals and assists** from [football-data.org](https://www.football-data.org). The free plan covers 12 competitions: Premier League, Championship, LaLiga, Serie A, Bundesliga, Ligue 1, Eredivisie, Liga Portugal, Brasileirão, Champions League, Euros and World Cup.
- **Card prices**: today's eBay UK asking prices for each player's cards, from the official eBay Browse API. Lots, packs, shirts and photos are filtered out.
- **Headlines** from the BBC Sport, Guardian and Sky Sports football feeds that mention your players.

The website (`index.html`) reads `players.json` and the data in `data/`. Nothing is typed in by hand except the player list.

## Files

| File | What it does |
|---|---|
| `index.html` | The website |
| `players.json` | Your player list (edit this to add or remove players) |
| `update.mjs` | The daily update script |
| `seed.json` | Starting data from the old site (sold prices, recent headlines). Used once. |
| `.github/workflows/daily.yml` | Runs the update every morning at 06:17 UK time |

## Secrets

Add these under **Settings → Secrets and variables → Actions → New repository secret**:

| Name | Where it comes from |
|---|---|
| `FOOTBALL_DATA_KEY` | The API token football-data.org emails you after registering |
| `EBAY_CLIENT_ID` | eBay developer account → Application Keys → **Production** → App ID (Client ID) |
| `EBAY_CLIENT_SECRET` | Same place → Cert ID (Client Secret) |

If a key is missing, that part is skipped and the rest still updates. The **Data** page on the site shows what worked.

## players.json fields

`name` (required), `pos`, `born` (YYYY-MM-DD, works out the age), `nat`, `club`, `league`, `value` (£m), `valueDate`.
For legends: `"legacy": true`, plus `years` and `clubs`.
Optional: `ebay` (a different eBay search, e.g. `"Pele"`), `ebayMust` (words a listing title must contain), `team` (football-data team name, if the club isn't matched automatically), `aliases` (other spellings, used to match headlines).

## Limits

- The card prices are asking prices, not sold prices.
- Clubs outside the 12 free competitions (e.g. Barnet) get card prices and news but no match results.
- Goals and assists come from the competition scorer tables, checked once a day. If a team plays twice between checks, the goals go on the later match (marked ~).
- For fun and personal use. Not financial advice.

# The Diplomat

A civic feed. The home page lists federal bills and resolutions from the current Congress. Enter your home address to see your county supervisors, state legislators and members of Congress, how they voted, what they sponsored, and what's on your county board's agenda, newest first.

## Run it

You need [Node.js](https://nodejs.org/) 20 or newer.

```
cd the-diplomat
copy .env.example .env      (Windows)   or   cp .env.example .env   (Mac/Linux)
npm install
npm start
```

Then open http://localhost:3000 for the federal legislation board, or enter your address for a personal feed.

## Deploy

[Vercel](https://vercel.com) hosts the site. The page files in `public/` are served as-is. A request for `/api/feed` runs `api/feed.js`, which is the same feed as the local server.

```
vercel login
vercel --prod
```

Put `CONGRESS_API_KEY` and `OPENSTATES_API_KEY` in the Vercel project settings. Do not commit `.env` or `.env.local`.

## Database

House votes, Senate votes, and the federal bill catalog are saved in a Postgres database from [Neon](https://neon.com), connected to the Vercel project. Vercel gives the live site the database address as `DATABASE_URL`. The tables are listed in [db/schema.sql](db/schema.sql).

```
vercel env pull          writes DATABASE_URL to .env.local, for this computer
npm run db:setup         creates the tables
npm run senate:upload    uploads Senate vote files saved in data/senate
npm run bills:sync       downloads all bills for the current Congress into the catalog
```

All of these are safe to run again. Without `DATABASE_URL`, the site still runs and keeps votes and bills in memory until the server stops. The home page also refreshes a few newest bill pages from Congress.gov about every 15 minutes.

## API keys (both free)

Put them in `.env`. The site runs without them, with less data.

| Key | What it unlocks | Sign up |
| --- | --- | --- |
| `CONGRESS_API_KEY` | Federal bills your members sponsored and co-sponsored. Without it, the shared `DEMO_KEY` is used, which allows only a few requests an hour. | https://api.congress.gov/sign-up/ |
| `OPENSTATES_API_KEY` | Your state senator and delegate by name, their bills, and their floor votes. | https://open.pluralpolicy.com/accounts/signup/ |

## Where the data comes from

| Feed section | Source |
| --- | --- |
| Your districts | U.S. Census geocoder (address to congressional, state senate, state house, county) |
| Who your members of Congress are | [unitedstates/congress-legislators](https://github.com/unitedstates/congress-legislators) |
| House votes | Office of the Clerk roll-call XML for the calendar year, saved in the database. A visit finds the highest roll number at most every 15 minutes, then downloads up to 20 missing vote files (newest first). Saved rolls are not downloaded again. The yearly index page often 404s, so the app can also find the newest roll by probing the files. |
| Senate votes | Senate.gov roll-call XML for the current session, saved in the database. A visit downloads the list of roll calls at most every 15 minutes, then up to 20 vote files: ones the list shows as changed, then ones not saved yet. A saved file that matches the list is not downloaded again. |
| Federal bill catalog (home page) | Congress.gov API (`/api/legislation`), saved in the database |
| Federal bills your members sponsored | Congress.gov API |
| Virginia General Assembly | Open States / Plural API |
| Orange County Board of Supervisors | County Agenda Center and News Flash (CivicPlus) |
| Background research links | Wikipedia, Ballotpedia, OpenSecrets, FEC, GovTrack, Vote Smart, VPAP, news search |

## Adding counties

County records live in one list, `data/counties.json`. `npm run census` downloads the Census Bureau county file and fills the name and state for every county, including Puerto Rico's municipios. Other fields stay blank until a later script finds them. The file layout and the rules are in [docs/data-flow.md](docs/data-flow.md).

## Tests

`npm test` runs the feed builder against sample responses shaped like each real service, then a live Census QA that geocodes about 20 real addresses across the country and prints districts plus Congress members. Run only that QA with `npm run qa:addresses` (needs network).

## Known limits of this first version

- Orange County supervisors are listed as a whole board. The site doesn't yet work out which supervisor district your address is in.
- House and Senate votes accumulate in the database: each visit downloads up to 20 new roll-call files per chamber. The feed shows 30 cards at a time.
- Data is cached in memory for 10 to 60 minutes. Restart the server to refresh right away.

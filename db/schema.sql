-- one row per roll call. the senate.gov list fills the summary, the vote file fills who voted.
create table if not exists senate_votes (
  congress int not null,
  session int not null,
  number int not null,
  vote_date timestamptz,
  question text,
  result text,
  bill text,
  title text,
  yeas int,
  nays int,
  -- what the senate.gov list says now
  list_mark text,
  -- what the list said when the vote file was downloaded. empty means not downloaded
  file_mark text,
  -- set while one visit is downloading this file
  claimed_at timestamptz,
  primary key (congress, session, number)
);

-- one row per senator per roll call
create table if not exists senate_positions (
  congress int not null,
  session int not null,
  number int not null,
  lis_id text not null,
  state text,
  last_name text,
  vote_cast text,
  primary key (congress, session, number, lis_id)
);

-- the feed asks for one state's senators
create index if not exists senate_positions_state on senate_positions (congress, session, state);

-- when the list was last downloaded
create table if not exists senate_sessions (
  congress int not null,
  session int not null,
  list_checked_at timestamptz,
  primary key (congress, session)
);

-- house clerk files live under a calendar year, not congress/session.
-- file_mark empty means the roll xml has not been downloaded yet.
create table if not exists house_votes (
  year int not null,
  number int not null,
  vote_date timestamptz,
  question text,
  result text,
  bill text,
  title text,
  yeas int,
  nays int,
  file_mark text,
  claimed_at timestamptz,
  primary key (year, number)
);

-- one row per representative per house roll call
create table if not exists house_positions (
  year int not null,
  number int not null,
  bioguide_id text not null,
  state text,
  last_name text,
  vote_cast text,
  primary key (year, number, bioguide_id)
);

create index if not exists house_positions_state on house_positions (year, state);

-- highest roll number we have seen for the year, and when we last checked
create table if not exists house_years (
  year int not null primary key,
  highest_known int,
  list_checked_at timestamptz
);

-- federal bill catalog for the main legislation page (metadata only, no full text).
create table if not exists federal_bills (
  congress int not null,
  bill_type text not null,
  number text not null,
  title text,
  introduced_date date,
  latest_action_date date,
  latest_action_text text,
  origin_chamber text,
  update_date timestamptz,
  url text,
  primary key (congress, bill_type, number)
);

create index if not exists federal_bills_latest
  on federal_bills (latest_action_date desc nulls last, introduced_date desc nulls last);

create index if not exists federal_bills_update
  on federal_bills (update_date desc nulls last);

-- when we last pulled from congress.gov for this congress
create table if not exists federal_bill_sync (
  congress int not null primary key,
  checked_at timestamptz,
  full_synced_at timestamptz
);

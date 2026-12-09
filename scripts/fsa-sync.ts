import { createClient, SupabaseClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import * as path from 'path';

// ============================================================
// CONFIG
// ============================================================
const SUPABASE_URL = process.env.SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const FSA_API_BASE = 'https://api.ratings.food.gov.uk/Establishments/basic';
const FSA_HEADERS = { 'x-api-version': '2' };
const PAGE_SIZE = 10000;
const BATCH_SIZE = 500;
const MAX_ERROR_RATE = 0.05; // if more than 5% of upserts fail, don't advance the page
const STATE_FILE = path.join(__dirname, '../state.json');
const TABLE_NAME = 'establishments'; // used only for the health check / keep-alive

// ============================================================
// TYPES
// ============================================================
interface State {
  page: number;
}

interface FsaEstablishment {
  FHRSID: number;
  LocalAuthorityBusinessID: string | null;
  BusinessName: string | null;
  BusinessType: string | null;
  BusinessTypeID?: number | null;
  RatingValue: string | null;
  RatingDate: string | null;
  RatingKey?: string | null;
  AddressLine1?: string | null;
  AddressLine2?: string | null;
  AddressLine3?: string | null;
  AddressLine4?: string | null;
  PostCode?: string | null;
  Phone?: string | null;
  LocalAuthorityCode?: string | null;
  LocalAuthorityName?: string | null;
  LocalAuthorityEmailAddress?: string | null;
  LocalAuthorityWebSite?: string | null;
  SchemeType?: string | null;
  NewRatingPending?: boolean | null;
  RightToReply?: string | null;
  ChangesByServerID?: number | null;
  Distance?: number | null;
  geocode?: { longitude: string | null; latitude: string | null } | null;
  scores?: {
    Hygiene: number | null;
    Structural: number | null;
    ConfidenceInManagement: number | null;
  } | null;
  links?: { rel: string; href: string }[];
}

interface FsaApiResponse {
  establishments: FsaEstablishment[];
  meta: {
    dataVersion: string;
    apiVersion: string;
    returncode: string;
    totalCount: number;
    returnedCount: number;
    pageSize: number;
    pageNumber: number;
    pageCount: number;
  };
}

interface FetchResult {
  establishments: FsaEstablishment[];
  pageCount: number;
}

interface UpsertParams {
  p_fhrsid: number;
  p_business_name: string | null;
  p_business_type: string | null;
  p_business_type_id: number | null;
  p_address_line1: string | null;
  p_address_line2: string | null;
  p_address_line3: string | null;
  p_address_line4: string | null;
  p_post_code: string | null;
  p_phone: string | null;
  p_local_authority_code: string | null;
  p_local_authority_name: string | null;
  p_local_authority_business_id: string | null;
  p_local_authority_email: string | null;
  p_local_authority_website: string | null;
  p_scheme_type: string | null;
  p_rating_value: string | null;
  p_rating_key: string | null;
  p_rating_date: string | null;
  p_new_rating_pending: boolean | null;
  p_right_to_reply: string | null;
  p_changes_by_server_id: number | null;
  p_distance: number | null;
  p_score_hygiene: number | null;
  p_score_structural: number | null;
  p_score_confidence_in_mgmt: number | null;
  p_longitude: number | null;
  p_latitude: number | null;
}

// ============================================================
// STATE MANAGEMENT
// ============================================================
function readState(): State {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const state = JSON.parse(raw) as State;
    if (!Number.isInteger(state.page) || state.page < 1) return { page: 1 };
    return state;
  } catch {
    console.log('No state.json found, starting from page 1');
    return { page: 1 };
  }
}

function writeState(state: State): void {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  console.log(`✓ State saved — next run will use page ${state.page}`);
}

// ============================================================
// HEALTH CHECK (also keeps the free-tier project active)
// ============================================================
async function checkDatabase(supabase: SupabaseClient): Promise<void> {
  const { count, error } = await supabase
    .from(TABLE_NAME)
    .select('*', { count: 'estimated', head: true });

  if (error) {
    throw new Error(`Database not reachable (paused?): ${error.message}`);
  }
  console.log(`✓ Database reachable — ~${count ?? '?'} rows in ${TABLE_NAME}\n`);
}

// ============================================================
// FETCH FROM FSA API
// Returns null when the page is past the end of the dataset.
// ============================================================
async function fetchEstablishments(page: number): Promise<FetchResult | null> {
  const url = `${FSA_API_BASE}/${page}/${PAGE_SIZE}`;
  console.log(`Fetching page ${page} from: ${url}`);

  const response = await fetch(url, { headers: FSA_HEADERS });

  if (response.status === 404) {
    console.log(`Page ${page} returned 404 — past the end`);
    return null;
  }

  if (!response.ok) {
    throw new Error(`FSA API error: ${response.status} ${response.statusText}`);
  }

  const data = (await response.json()) as FsaApiResponse;
  const establishments = data.establishments ?? [];
  const pageCount = data.meta?.pageCount ?? 0;

  // The API returns 200 with an empty list for out-of-range pages,
  // so an empty page (or page > pageCount) means we've reached the end.
  if (establishments.length === 0 || (pageCount > 0 && page > pageCount)) {
    console.log(`Page ${page} is empty — past the end`);
    return null;
  }

  console.log(`✓ Fetched ${establishments.length} establishments (page ${page}${pageCount > 0 ? ` of ${pageCount}` : ''})`);

  return { establishments, pageCount };
}

// ============================================================
// MAP FSA RESPONSE TO RPC PARAMS
// ============================================================
function toNumber(value: string | null | undefined): number | null {
  if (!value) return null;
  const n = parseFloat(value);
  return isNaN(n) ? null : n;
}

function mapToParams(e: FsaEstablishment): UpsertParams {
  return {
    p_fhrsid:                      e.FHRSID,
    p_business_name:               e.BusinessName               ?? null,
    p_business_type:               e.BusinessType               ?? null,
    p_business_type_id:            e.BusinessTypeID             ?? null,
    p_address_line1:               e.AddressLine1               ?? null,
    p_address_line2:               e.AddressLine2               ?? null,
    p_address_line3:               e.AddressLine3               ?? null,
    p_address_line4:               e.AddressLine4               ?? null,
    p_post_code:                   e.PostCode                   ?? null,
    p_phone:                       e.Phone                      ?? null,
    p_local_authority_code:        e.LocalAuthorityCode         ?? null,
    p_local_authority_name:        e.LocalAuthorityName         ?? null,
    p_local_authority_business_id: e.LocalAuthorityBusinessID   ?? null,
    p_local_authority_email:       e.LocalAuthorityEmailAddress ?? null,
    p_local_authority_website:     e.LocalAuthorityWebSite      ?? null,
    p_scheme_type:                 e.SchemeType                 ?? null,
    p_rating_value:                e.RatingValue                ?? null,
    p_rating_key:                  e.RatingKey                  ?? null,
    p_rating_date:                 e.RatingDate                 ?? null,
    p_new_rating_pending:          e.NewRatingPending           ?? null,
    p_right_to_reply:              e.RightToReply               ?? null,
    p_changes_by_server_id:        e.ChangesByServerID          ?? null,
    p_distance:                    e.Distance                   ?? null,
    p_score_hygiene:               e.scores?.Hygiene            ?? null,
    p_score_structural:            e.scores?.Structural         ?? null,
    p_score_confidence_in_mgmt:    e.scores?.ConfidenceInManagement ?? null,
    p_longitude:                   toNumber(e.geocode?.longitude),
    p_latitude:                    toNumber(e.geocode?.latitude),
  };
}

// ============================================================
// UPSERT TO SUPABASE IN BATCHES
// Returns the number of failed upserts in the batch.
// ============================================================
async function upsertBatch(
  supabase: SupabaseClient,
  rows: UpsertParams[],
  batchNumber: number,
  totalBatches: number
): Promise<number> {
  const results = await Promise.all(rows.map(row => supabase.rpc('upsert_establishment', row)));
  const errors = results.filter(r => r.error);

  if (errors.length > 0) {
    console.error(`  ✗ ${errors.length} errors in batch ${batchNumber}:`);
    errors.slice(0, 3).forEach(r => console.error(`    ${r.error?.message}`));
  }

  console.log(`  ✓ Batch ${batchNumber}/${totalBatches} — ${rows.length - errors.length}/${rows.length} upserted`);
  return errors.length;
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  console.log('=== FSA Establishments Sync ===');
  console.log(`Started: ${new Date().toISOString()}\n`);

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables');
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  // 1. Make sure the database is up before doing anything (and touch it every run)
  await checkDatabase(supabase);

  // 2. Read current page from state
  const state = readState();
  let page = state.page;
  console.log(`Current page: ${page}\n`);

  // 3. Fetch; if we've run off the end, wrap round to page 1 in the same run
  let result = await fetchEstablishments(page);
  if (result === null && page !== 1) {
    console.log('Wrapping round to page 1 for this run\n');
    page = 1;
    result = await fetchEstablishments(page);
  }
  if (result === null) {
    throw new Error('Page 1 returned no establishments — not touching state');
  }

  // 4. Map to RPC params
  const rows = result.establishments.map(mapToParams);
  console.log(`\nMapped ${rows.length} establishments`);
  console.log(`  With coordinates:    ${rows.filter(r => r.p_latitude !== null).length}`);
  console.log(`  Without coordinates: ${rows.filter(r => r.p_latitude === null).length}\n`);

  // 5. Upsert in batches
  console.log(`Upserting ${rows.length} rows in batches of ${BATCH_SIZE}...`);
  const totalBatches = Math.ceil(rows.length / BATCH_SIZE);
  let failed = 0;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    failed += await upsertBatch(supabase, rows.slice(i, i + BATCH_SIZE), i / BATCH_SIZE + 1, totalBatches);
  }

  // 6. Only advance if the page actually landed; otherwise retry it tomorrow
  if (failed / rows.length > MAX_ERROR_RATE) {
    writeState({ page });
    throw new Error(`${failed}/${rows.length} upserts failed — page ${page} will be retried next run`);
  }

  // The basic endpoint doesn't return pageCount, so normally we just move on
  // and let the empty-page check wrap us back to page 1 at the end.
  const nextPage = result.pageCount > 0 && page >= result.pageCount ? 1 : page + 1;
  writeState({ page: nextPage });

  console.log(`\n✓ Sync complete: ${new Date().toISOString()}`);
}

main().catch(err => {
  console.error('\n✗ Sync failed:', err);
  process.exit(1);
});
#!/usr/bin/env node
/**
 * Retention — the PURGE half of Doc 03 §6 ("supporters inactive for 24
 * months are re-consented or purged").
 *
 * Purges by ANONYMIZING the supporter row, never by deleting it:
 * consent_events is append-only legal evidence (CLAUDE.md guardrail #3), and
 * db/006 removed the ON DELETE CASCADE from consent_events.supporter_id
 * specifically so a hard delete can't take that evidence with it. district_matches
 * lat/long is cleared too — the state/senate district numbers stay for
 * aggregate reporting, but the precise geocoded point does not need to
 * survive a purge.
 *
 * The RE-CONSENT half is not implemented here: it would need its own
 * counsel-reviewed language (guardrail #2), which does not exist yet. See
 * CLAUDE.md's Known Gaps. This job only ever removes people from the active
 * set; it never re-adds anyone or sends mail.
 *
 * Defaults to a dry run — nothing is written unless you pass --execute.
 *
 *   npm run retention:purge             # report only
 *   npm run retention:purge -- --execute
 */
import pg from 'pg'

const INACTIVITY_MONTHS = 24
const execute = process.argv.includes('--execute')

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env.local and fill it in.')
  process.exit(1)
}

const client = new pg.Client({
  connectionString,
  ssl: process.env.DATABASE_SSL === 'false' ? undefined : { rejectUnauthorized: false },
})
await client.connect()

// last_activity_at is stamped on every sign-up and re-sign-up
// (app/api/signup/route.ts). Rows written before that existed fall back to
// created_at, which is the best available signal for them.
const { rows: candidates } = await client.query(
  `SELECT id FROM supporters
    WHERE status = 'active'
      AND coalesce(last_activity_at, created_at) < now() - ($1 || ' months')::interval`,
  [INACTIVITY_MONTHS],
)

if (candidates.length === 0) {
  console.log('No supporters past the retention window.')
  await client.end()
  process.exit(0)
}

// Never log PII (CLAUDE.md guardrail #9) — a count and a UUID, nothing else.
console.log(
  `${candidates.length} supporter(s) inactive past ${INACTIVITY_MONTHS} months.` +
    (execute ? ' Anonymizing…' : ' Dry run — pass --execute to anonymize.'),
)

if (!execute) {
  await client.end()
  process.exit(0)
}

try {
  await client.query('BEGIN')
  for (const { id } of candidates) {
    await client.query(
      `UPDATE supporters SET
         first_name = '[purged]',
         last_name = '[purged]',
         email = 'purged+' || id || '@purged.invalid',
         cell_phone = '',
         other_phone = NULL,
         home_street = '[purged]', home_street2 = NULL, home_city = '[purged]', home_zip = '',
         employer_name = '[purged]', employer_street = '[purged]', employer_city = '[purged]', employer_zip = '',
         role_other = CASE WHEN role_other IS NOT NULL THEN '[purged]' ELSE NULL END,
         status = 'purged',
         updated_at = now()
       WHERE id = $1`,
      [id],
    )
    await client.query(
      `UPDATE district_matches SET latitude = NULL, longitude = NULL WHERE supporter_id = $1`,
      [id],
    )
  }
  await client.query('COMMIT')
  console.log(`Purged ${candidates.length} supporter(s). Their consent_events rows are untouched.`)
} catch (err) {
  await client.query('ROLLBACK')
  console.error('FAILED', err.message)
  await client.end()
  process.exit(1)
}

await client.end()

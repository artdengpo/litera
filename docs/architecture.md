# Litera architecture

## Request and data flow

```mermaid
flowchart LR
  Browser -->|Email/password and session| Auth[Supabase Auth]
  Reader[Public reader in browser]
  Browser -->|books REST requests with anon key + user session| DB[(Supabase public.books)]
  DB -->|RLS: auth.uid() = owner| Browser
  Browser -->|hash-only create/revoke RPC| DB
  Reader -->|SHA-256 token hash| DB
  DB -->|allowlisted public book fields| Reader
  Browser -->|Bearer token: generate / export / delete account| App[Python server on Render]
  App -->|Validate bearer token| Auth
  App -->|generation prompt; no book database access| LLM[GigaChat or OpenRouter]
  LLM -->|generated text| App
  App -->|EPUB / DOCX / PDF or generated text| Browser
  Browser -->|local cache and manual JSON backup| Local[Browser storage / user device]
  App -->|admin user deletion, server-only service key| Auth
```

## Components

- `index.html`, `styles.css`, and `app.js` implement the browser application.
- Supabase JS handles sign-in and direct access to `public.books`. The browser uses the public anon key and the signed-in user's token; RLS policies restrict rows to `owner = auth.uid()`.
- `server.py` serves the static allowlist and API routes. It validates Supabase access tokens through Supabase Auth before generation, export, or account deletion.
- `llm.py` sends the supplied story premise, notes, chapter plan, and relevant previous-chapter context to the configured provider. The server does not read or write the Supabase books table.
- `pdf_export.py` creates PDFs with ReportLab. `book_exports.py` creates EPUB and DOCX packages with the Python standard library.
- `supabase.sql` defines the books table and owner-scoped RLS. Deleting a Supabase Auth user cascades to that user's book rows.
- Public sharing uses an RLS-protected link table with `SECURITY DEFINER` RPCs. The browser generates a random 256-bit bearer token, keeps it in the URL fragment, and sends only its SHA-256 hash to Supabase. The reader RPC returns an allowlist of title/author/genre/language and chapter titles/summaries/text; it excludes notes, character/world details, and version history. Links expire within 1–30 days, one active link is kept per book, and the owner can revoke it.
- `render.yaml` deploys the Python service and checks `/health`.

## Persistence and operational limits

- Supabase stores each book as JSONB with `id`, `owner`, and `updated_at`. Browser `localStorage` is a per-account cache; manual JSON backups are unencrypted.
- Users can also manually export an AES-256-GCM encrypted JSON backup. A passphrase-derived PBKDF2-SHA-256 key is not stored; losing the passphrase means the backup cannot be decrypted.
- The daily writing target and the day's starting word count are stored separately in browser `localStorage`, scoped to the current account on that device; they are not included in cloud sync or book backups.
- Rate-limit counters and the four-slot work semaphore live in process memory. Limits are not shared across multiple server instances and reset when an instance restarts.
- When `SUPABASE_SERVICE_ROLE_KEY` is configured and the current `supabase.sql` migration is applied, generate/export/account-deletion requests are also checked atomically against a Supabase event table shared across server instances. Identifiers are HMACed before storage. RPC errors fail closed. Without the service key, only in-process limits apply.
- The PWA service worker caches only the same-origin application shell and static artwork. It excludes `/api/` and third-party services; it does not cache cloud books or authenticate offline.
- Render's standard HTTP access log includes request metadata such as client address, route, time, and status. Application logs avoid writing book prompts or generated text.
- Account deletion requires `SUPABASE_SERVICE_ROLE_KEY` on the server. It is never sent to the browser. Do not set it if server-side account deletion is not needed.
- No automatic off-site database backup, usage ledger, Sentry integration, or scheduled trash purge is currently configured. The public reader requires a network connection and the public Supabase RPC; it does not cache shared books.

## External services and secrets

Required server configuration depends on enabled features: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and one LLM provider key/model. `SUPABASE_SERVICE_ROLE_KEY` is optional and server-only. The Supabase browser library is pinned to a jsDelivr version and protected with Subresource Integrity; Google Fonts are requested from Google Fonts.

Before public launch, confirm the Supabase and Render regions, provider retention/training settings, Auth CAPTCHA and redirect URLs, and the legal notices in `privacy-policy-draft.md` and `terms-draft.md`.

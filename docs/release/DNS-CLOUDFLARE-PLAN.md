# DNS inventory and Cloudflare migration plan (eticketsgo.com)

First prepared 2026-10-25, re-checked and completed 2026-12-24. **Nothing here has been changed
at GoDaddy or Cloudflare.** The nameserver change needs the owner's approval, and the owner
makes it.

## 1. Why GoDaddy forwarding cannot do it

The apex `eticketsgo.com` is served by GoDaddy's forwarding service (A 3.33.251.168 and
15.197.225.128). Measured again on 2026-12-24:

| Request                                                | GET                               | HEAD |
| ------------------------------------------------------ | --------------------------------- | ---- |
| `https://eticketsgo.com/`                              | 301 `https://www.eticketsgo.com/` | 405  |
| `https://eticketsgo.com/events?city=pune&utm_source=x` | 404                               | 405  |
| `http://eticketsgo.com/privacy`                        | 404                               | 405  |

GoDaddy's own documentation offers only these forwarding settings: type Permanent (301),
Temporary (302) or Forward with masking; a destination URL; HTTPS applied automatically. No
page mentions keeping the path or the query string, and the v2 API has no such field either
(`type`, `url`, `mask` only). Sources:

- https://www.godaddy.com/help/forward-my-godaddy-domain-12123
- https://www.godaddy.com/help/what-forwarding-types-are-available-2376
- https://developer.godaddy.com/en/docs/api-users/domains/manage/forwarding

GoDaddy DNS also cannot point the apex at Railway (no CNAME or ALIAS at the apex). So the path
is lost on every event link, booking link and `utm_` campaign link, and crawlers get 404/405.

Cloudflare (free plan) fixes it with a Redirect Rule on a proxied apex record: 301 to
`https://www.eticketsgo.com` + same path + same query, for GET and HEAD, HTTP and HTTPS.

Considered and not recommended: pointing the apex A records at a third-party redirect service
(keeps GoDaddy DNS, but adds a paid vendor in front of every apex link and still needs a DNS
change at the apex).

## 2. Inventory (public DNS, 8.8.8.8, 2026-12-24)

Authoritative: `ns05.domaincontrol.com`, `ns06.domaincontrol.com` (GoDaddy). SOA serial 2026120700. **DNSSEC: off** (no DS, no DNSKEY). **CAA: none.** No AAAA, no HTTPS records.
TTL 3600 unless stated.

| Name                           | Type  | Value                                                                               | Purpose                           | Cloudflare proxy |
| ------------------------------ | ----- | ----------------------------------------------------------------------------------- | --------------------------------- | ---------------- |
| `@`                            | A     | 3.33.251.168, 15.197.225.128                                                        | GoDaddy forwarding (replaced)     | see Step 1.4     |
| `@`                            | MX 0  | `eticketsgo-com.mail.protection.outlook.com`                                        | Microsoft 365 mail                | n/a              |
| `@`                            | TXT   | `v=spf1 include:spf.protection.outlook.com -all`                                    | SPF (Microsoft 365)               | n/a              |
| `@`                            | TXT   | `v=verifydomain MS=2720010`                                                         | Microsoft 365 domain verification | n/a              |
| `@`                            | TXT   | `google-site-verification=7raXg0p-Nx1F26PLL1VclSW57HgbZDhbBHRoTGw-0tk`              | Search Console Domain property    | n/a              |
| `_dmarc`                       | TXT   | `v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc_rua@onsecureserver.net;` | DMARC (reports to GoDaddy)        | n/a              |
| `mail`                         | MX 10 | `feedback-smtp.ap-south-1.amazonses.com`                                            | SES custom MAIL FROM (bounces)    | n/a              |
| `mail`                         | TXT   | `v=spf1 include:amazonses.com ~all`                                                 | SPF for SES MAIL FROM             | n/a              |
| `<token>._domainkey` (x3)      | CNAME | `<token>.dkim.amazonses.com`                                                        | SES DKIM - **from zone export**   | DNS only         |
| `autodiscover`                 | CNAME | `autodiscover.outlook.com`                                                          | Microsoft 365 (Outlook setup)     | DNS only         |
| `enterpriseregistration`       | CNAME | `enterpriseregistration.windows.net`                                                | Microsoft Entra                   | DNS only         |
| `enterpriseenrollment`         | CNAME | `enterpriseenrollment-s.manage.microsoft.com`                                       | Microsoft Intune                  | DNS only         |
| `www`                          | CNAME | `0es2hh9f.up.railway.app`                                                           | PROD customer-web + app links     | DNS only         |
| `api`                          | CNAME | `n37igjrk.up.railway.app`                                                           | PROD api                          | DNS only         |
| `admin`                        | CNAME | `txc8niw0.up.railway.app`                                                           | PROD admin-web                    | DNS only         |
| `organizer`                    | CNAME | `8vaccm00.up.railway.app`                                                           | PROD organizer-web                | DNS only         |
| `qa` (TTL 1800)                | CNAME | `1fbkzr49.up.railway.app`                                                           | QA customer-web                   | DNS only         |
| `api-qa`                       | CNAME | `ktndx6oh.up.railway.app`                                                           | QA api                            | DNS only         |
| `admin-qa`                     | CNAME | `s8wvm98p.up.railway.app`                                                           | QA admin-web                      | DNS only         |
| `organizer-qa`                 | CNAME | `31by3s2m.up.railway.app`                                                           | QA organizer-web                  | DNS only         |
| `_railway-verify.www`          | TXT   | `railway-verify=3b178aff898086140e2b1c3367b148aedd88d57f4053051590ca12f9c2b2d533`   | Railway domain verification       | n/a              |
| `_railway-verify.api`          | TXT   | `railway-verify=adc278b4bef175e5a5a39b8783987926d035968e6a11fc9dfb0cd0aac72ca85c`   | Railway                           | n/a              |
| `_railway-verify.admin`        | TXT   | `railway-verify=29906b879b126f629eb2d5c2bcf0b5ce976e5c5ea3285fea76b4f7031ba8b9e5`   | Railway                           | n/a              |
| `_railway-verify.organizer`    | TXT   | `railway-verify=c52063d95600755b044d4fa77d67b4ccdf8ccdbecc7924d508efb13917963208`   | Railway                           | n/a              |
| `_railway-verify.qa`           | TXT   | `railway-verify=1e92587be2d9631a41af710f8f021d01285fdb5c2a35bc9d9cb9a590c90b81c8`   | Railway                           | n/a              |
| `_railway-verify.api-qa`       | TXT   | `railway-verify=59027c75bd98414b205ed69e5bd608c633bfa9f55bd30830dffbc05a158958e7`   | Railway                           | n/a              |
| `_railway-verify.admin-qa`     | TXT   | `railway-verify=b4a56622e32f9282226fd39aed311518796a8596e05aec50ca5ad8b0d035c27c`   | Railway                           | n/a              |
| `_railway-verify.organizer-qa` | TXT   | `railway-verify=34fcc9acb0e34f4d4e96a016aca735cae2472ace98ea9d3d4b8074b0c9509a68`   | Railway                           | n/a              |
| `_domainconnect`               | CNAME | `_domainconnect.gd.domaincontrol.com`                                               | GoDaddy-only helper               | **do not copy**  |

**Only in the zone export, so the export is mandatory (Step 0):** the three SES DKIM CNAMEs
(random names, not discoverable from outside), and any other `_domainkey` or TXT record on an
unlisted name. Microsoft 365 DKIM (`selector1/selector2._domainkey`) is not published today
(separate improvement, not part of this move).

Old names seen in certificate logs (`app`, `beta`, `book`, `mail`, `webmail`, `cpanel`,
`webdisk`, `cpcalendars`, `cpcontacts`, `mail.book`, `www.app`, `www.beta`, `www.book`) have no
address records today. Copy them only if they appear in the export.

**Mobile app links.** Android App Links are declared for `www.eticketsgo.com` only
(`EXPO_PUBLIC_WEB_HOST`), verified against
`https://www.eticketsgo.com/.well-known/assetlinks.json` (200 today). They keep working as long
as `www` stays a DNS-only CNAME to Railway. The apex is not an app-link host, so the redirect
does not affect app verification. iOS has no `apple-app-site-association` yet (no iOS release);
not affected by this move.

**Railway apex domains added 2026-12-24.** `eticketsgo.com`, `eticketsgo.in` and
`www.eticketsgo.in` were added as custom domains on PROD customer-web (unverified, no traffic,
no deploy). The Redirect Rule plan below does not need them; remove them after the move (keep the
.in ones until the .in decision). The storefront middleware
(`apps/customer-web/lib/canonical-host.ts`) would also 301 these hosts with path and query, as a
fallback.

## 3. Migration plan (no downtime, no email interruption)

Why it is safe: during and after the switch, GoDaddy and Cloudflare answer identically for every
record except the apex, so whichever nameserver a resolver uses, web, API, app links and mail
keep working. The GoDaddy zone is left untouched as the rollback.

### Step 0 - Export (owner, 2 minutes, no impact)

1. GoDaddy > My Products > eticketsgo.com > DNS > **Export Zone File (Windows/BIND)**. Keep it
   as the rollback source. Do not commit it to the repo.
2. Send Eng the export (or the record list). Eng compares it with section 2 and adds every record
   missing from the table, especially the three SES DKIM CNAMEs.
3. Owner checks in SES (ap-south-1) > Identities > eticketsgo.com > DKIM that the three tokens
   shown there match the export.

### Step 1 - Build the Cloudflare zone (owner + Eng, no impact)

1. Cloudflare > Add a domain > `eticketsgo.com` > Free plan > let it scan.
2. Reconcile with the export record by record: add anything missing, delete anything the scan
   invented, and delete the `_domainconnect` record. Every record from section 2 exists with the
   same value.
3. Proxy status **DNS only (grey)** for every CNAME, every Railway host included (Railway issues
   its own certificates; proxying would break its verification and change TLS). MX/TXT have no
   proxy setting.
4. Apex: delete the two GoDaddy forwarding A records in Cloudflare's copy and add
   `A @ 192.0.2.1` **Proxied (orange)**. The address is a placeholder: the proxy answers before
   it is used.
5. Rules > **Redirect Rules** > Create (Single Redirect):
   - When: Hostname equals `eticketsgo.com`.
   - Then: Dynamic, `concat("https://www.eticketsgo.com", http.request.uri.path)`, status
     **301**, **Preserve query string: on**.
6. SSL/TLS: **Full**; Edge Certificates > Always Use HTTPS **on** (affects only the proxied
   apex).
7. Leave DNSSEC off in Cloudflare until a week after the move.
8. Eng checks the new zone before the switch by asking Cloudflare's nameservers directly:
   `nslookup -type=MX eticketsgo.com <cloudflare-ns>`, the same for TXT, `_dmarc`, `mail`, each
   DKIM name, `www`, `api`, `admin`, `organizer`, the QA names and every `_railway-verify`.
   Every answer must equal GoDaddy's. **Do not switch until this passes.**

### Step 2 - Switch nameservers (owner only, after approval)

1. GoDaddy > eticketsgo.com > Nameservers > **I'll use my own nameservers** > the two
   Cloudflare names. DNSSEC is already off at GoDaddy, so nothing else changes there.
2. Do not edit or delete anything in the GoDaddy DNS zone or GoDaddy forwarding (rollback).
3. Best time: a quiet hour (India night, US late evening). Propagation takes minutes to 48 h;
   nothing breaks during it because both zones agree.

### Step 3 - Verify (Eng, read-only, right after and again the next day)

```
for m in "" "-I"; do
  for u in https://eticketsgo.com/ "https://eticketsgo.com/events?city=pune&utm_source=newsletter&utm_campaign=x" \
           "http://eticketsgo.com/events/<slug>" "https://eticketsgo.com/booking/<id>?ref=1" \
           https://eticketsgo.com/privacy https://eticketsgo.com/sitemap.xml; do
    curl -s $m -o /dev/null -w "%{http_code} %{redirect_url}\n" "$u"; done; done
# expect 301, Location https://www.eticketsgo.com/<same path>?<same query>, GET and HEAD
curl -s -o /dev/null -w "%{http_code}\n" -L --max-redirs 3 https://eticketsgo.com/events   # 200, no loop
node apps/customer-web/scripts/seo-check.mjs https://www.eticketsgo.com --expect indexable
node scripts/deploy/verify-deployed.mjs   # PROD services healthy
```

- Every service 200: www, api `/api/health`, admin, organizer, qa, api-qa, admin-qa,
  organizer-qa. Railway dashboard: every custom domain still "verified".
- `https://www.eticketsgo.com/.well-known/assetlinks.json` 200; tapping a www event link on the
  Android phone opens the app.
- Mail: send from an outside account to support@eticketsgo.com (arrives); trigger one SES email
  (QA password reset) and check headers show `spf=pass`, `dkim=pass` (d=eticketsgo.com) and
  `dmarc=pass`.
- Search Console Domain property still verified.

### Rollback (any time)

GoDaddy > Nameservers > **GoDaddy defaults**. The untouched GoDaddy zone answers exactly as
before. If only the redirect misbehaves, disable the Redirect Rule in Cloudflare (instant).

## 4. eticketsgo.in (separate)

Registry status since 2026-07-17: **client hold** (plus delete, renew, update and transfer
prohibited); registered 2026-07-12, expires 2029-07-12, nameservers ns57/ns58.domaincontrol.com.
On hold the registry publishes no DNS, so the name does not resolve at all. Only GoDaddy can lift
it: the owner contacts GoDaddy support (usually a pending registrant contact or identity
verification for .IN). After the hold is lifted, decide whether .in redirects to
www.eticketsgo.com (same Cloudflare Redirect Rule pattern, path and query kept) and add it then.

## 5. Risks

- A record missing from Cloudflare stops that function. Mitigation: Step 0 export, and the Step
  1.8 check against Cloudflare's nameservers before switching.
- DMARC is `p=quarantine`: losing the SES DKIM CNAMEs would send SES mail to spam. Step 3 checks
  `dkim=pass`.
- Proxying a Railway host by mistake breaks its certificate renewal. Step 1.3: all grey.

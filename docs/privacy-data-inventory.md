# Privacy-policy data list

This is the engineering input to the privacy policy and the store data-safety forms (addendum §H; setup guide
Part 5). It lists the personal and sensitive data the system stores **as built so far**, and the third parties it is
shared with. It is not legal text: the data-protection adviser turns it into the policy. The list is updated in every
milestone that adds a data category. Retention periods are still open (addendum §H; see "Not yet built" in the build
report).

| # | Data | Whose | Where it is stored | Why | Since |
|---|---|---|---|---|---|
| P1 | Email, display name, phone (optional), language | Winfield staff, farm owners and managers | `users` | Accounts, sign-in, invitations | M2 |
| P2 | Password (argon2id hash only), MFA secret (encrypted), failed sign-in count and lockout | Same | `user_credentials` | Account security | M2 |
| P3 | IP address, user agent and time of security events; who accessed which farm's data | Same | `audit_log`, sign-in records | Security and accountability (addendum §G.5) | M2 |
| P4 | Farm name, country, region and **time zone** | Farm account (may identify the owner) | `farms` | Farm accounts; due times in farm-local time | M2, M4 |
| P5 | **Block boundaries are location data**: the precise outline of each field (GeoJSON polygon, longitude/latitude) and its area, which can locate a farm and its owner | Farm account | `blocks.geo_boundary`, `blocks.area_ha` | Activation requires a mapped block (owner decision 2026-12-03); later, field-level weather and sensors | M4 |
| P6 | Supply and receipt records: quantities supplied and received, condition, planting date, who confirmed and when | Farm account, managers | `supply_batches`, `events` | The crop cycle record and traceability | M4 |
| P7 | Signed offline entitlement listing the cycles a person may record against | Managers, owners | Issued to the device only (not stored server-side) | Offline recording | M4 |

## Third parties that receive data

| Service | What is sent | Why | Since |
|---|---|---|---|
| Have I Been Pwned, Pwned Passwords range API | The first 5 hex characters of the SHA-1 of a new password (k-anonymity, padded). No email, name or IP of the user | Refuse passwords known from breaches (M2-2) | M2 |

## Notes for the adviser

- Block boundaries (P5) are visible to Winfield staff and to that farm's own owner and managers only (row-level
  security). Setting or replacing one is audited with the old and new area; the coordinates are not copied into the
  audit log.
- Location, photos, sensor readings and weather (spec §10, §11) arrive in M5–M11 and will be added here when built.

# Google Play listing: ETicketsGo 1.0.0

Source of truth for the Play Console listing and App content answers. Prepared 2026-12-05
for the **DeepTrics LLC** Google Play organization account (the owner created it under
the US entity). Nothing has been submitted. Uploads, declarations and review need the
owner's approval.

The release package with the signed bundle is kept outside git, in the owner's OneDrive:
`Documents/ETicketsGo-Releases/android-1.0.0-vc12/` (AAB, SHA256SUMS, BUILD-INFO.txt,
`store-assets/`, `docs/`, and a ZIP of all of it).

## Files

| File                                             | Use                                                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `play-icon-512.png`                              | App icon, 512 x 512, 32-bit PNG (the package calls it `store-assets/app-icon-512.png`)                            |
| `feature-graphic-1024x500.png`                   | Feature graphic, 1024 x 500, 24-bit PNG                                                                           |
| `screenshots/01..08-*.png`                       | 8 phone screenshots, 1080 x 2400, taken on a moto g31. QA demo content labelled "Sample event", synthetic account |
| `play-1.0.0/01-STORE-LISTING.md`                 | Name, short and full description, category, contacts, screenshot notes                                            |
| `play-1.0.0/02-DATA-SAFETY.md`                   | Data safety answers with evidence                                                                                 |
| `play-1.0.0/03-APP-CONTENT-DECLARATIONS.md`      | Ads, IARC, audience, financial, health, government, deletion, entity disclosures                                  |
| `play-1.0.0/04-REVIEWER-ACCESS.md`               | App access text for reviewers, and what to set up on production                                                   |
| `play-1.0.0/05-RELEASE-NOTES.md`                 | "What's new" and the internal change summary                                                                      |
| `play-1.0.0/06-QA-SECURITY-CERTIFICATION.md`     | vc12 test and security results, physical phone                                                                    |
| `play-1.0.0/07-PLAY-CONSOLE-SUBMISSION-GUIDE.md` | Step-by-step Play Console guide                                                                                   |
| `play-1.0.0/08-RELEASE-CHECKLIST.md`             | Done / owner / open checklist                                                                                     |
| `play-1.0.0/09-IMAGE-LICENSING.md`               | Source and licence of every image in the store assets                                                             |

In the `play-1.0.0` documents, `../store-assets/` means this folder.

## Keep these true

- When push, crash reporting or Play Integrity is switched on, update `02-DATA-SAFETY.md`
  and the Play form **before** that build is released.
- When real events exist on production, retake the screenshots on the production build,
  and check image rights first (`09-IMAGE-LICENSING.md`, section 3).
- The superseded drafts (QA test account, a scannable QA ticket, the October screenshots)
  stay in git history only.

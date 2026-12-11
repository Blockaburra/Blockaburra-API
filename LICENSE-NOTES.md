# Licence notes for Blockaburra

This file is a practical summary, not legal advice. When in doubt, read the
licence file in each upstream repository.

## This starter code

The original code in this repository (`api/`, `web/`) was written for
Blockaburra. Choose a licence for it (MIT is a common choice for a starter)
and add it as `LICENSE` before publishing. Until then, no licence is granted
by this note alone.

## Upstream components (forks)

Blockaburra is built from open-source projects. Each fork keeps its own
licence, and those terms travel with the code:

- **Editor** (`penguinmod.github.io`, derived from TurboWarp's scratch-gui):
  GPL-3.0. If you distribute a modified editor, you must provide the
  corresponding source under GPL-3.0 and keep licence/copyright notices.
  Publishing the fork publicly on GitHub is the straightforward way to do
  this — which is the plan.
- **Backend reference** (`PenguinMod-BackendApi`) and **home page**
  (`PenguinMod-Home`): check each repo's `LICENSE` file (MIT at time of
  writing) and retain the copyright and permission notices.
- **Other PenguinMod/Scratch components** (VM, blocks, paint, render,
  storage, extensions, libraries): licences vary — MIT, BSD-3-Clause,
  MPL-2.0, Apache-2.0, GPL-3.0 and others. Keep every `LICENSE`/`NOTICE`
  file exactly as upstream shipped it, in every fork, and comply with the
  strictest licence that applies to a combined work.
- **Assets**: costumes, sounds, fonts, emoji and images may have separate
  licences from the code. Do not assume an asset is free to reuse just
  because the code is. Replace branding assets with original Blockaburra
  artwork.

## Trademarks and branding

Open-source licences cover code, not trademarks.

- Do not present Blockaburra as PenguinMod, TurboWarp or Scratch, and do not
  imply endorsement by those projects or by MIT/Scratch Foundation.
- Use the Blockaburra name and original logo/assets everywhere users see
  branding. Factual statements like "based on PenguinMod, an open-source
  Scratch mod" in an about/credits page are fine.
- Check the `TRADEMARK` file in the editor repo before reusing any upstream
  names or logos.

## Publishing checklist

- [ ] Every fork is public with upstream `LICENSE` files intact
- [ ] Modified source is published (the forks themselves)
- [ ] Credits/about page names upstream projects and licences
- [ ] No upstream logos/branding in the Blockaburra UI
- [ ] No secrets (B2 keys, tokens) committed anywhere

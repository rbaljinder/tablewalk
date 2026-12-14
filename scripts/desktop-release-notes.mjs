import { readFileSync, writeFileSync } from 'node:fs';

// The publisher runs on Linux. Only the Mac runner can verify the built app.
export function desktopNotes(changelog, tag, signing) {
  const version = tag.replace(/^v/, '');
  const sections = changelog.split(/^## /m).slice(1);
  const hit = sections.find((section) => section.split(/\s/, 1)[0] === version);
  const notes = hit?.slice(hit.indexOf('\n') + 1).trim();
  let mac;
  if (signing === 'notarized') mac = 'The macOS app is signed and notarized.';
  else if (signing === 'unsigned') mac = 'The macOS app is unsigned and has no Apple notarization. macOS may block it on first open.';
  else throw new Error('Missing or invalid macOS signing status');

  return [
    ...(notes ? [notes, ''] : []),
    '### Desktop installers',
    '- **macOS** — ' + mac,
    '- **Windows** — The unsigned installer may trigger a SmartScreen warning.',
    '- **Linux** — Run `chmod +x` on the AppImage before opening it.',
    '',
    'You can also run `npx tablewalk` or use the `ghcr.io/rbaljinder/tablewalk` container image.',
    '',
  ].join('\n');
}

if (import.meta.main) {
  const signing = readFileSync('release-assets/mac-signing.txt', 'utf8').trim();
  writeFileSync('release-body.md', desktopNotes(readFileSync('CHANGELOG.md', 'utf8'), process.env.GITHUB_REF_NAME, signing));
}

import type { BookNote } from '@/types/book';
import type { AppService } from '@/types/system';
import { incomingNoteWins } from '@/utils/booknoteStamp';

/** With no common ancestor we cannot tell a concurrent edit from a stale
 * replica. Keep the losing revision locally before either copy is replaced.
 * Content addressing deduplicates repeat pulls and keeps remote IDs out of paths. */
export async function preserveNoteRevisions(
  service: Pick<AppService, 'writeFile'>,
  bookHash: string,
  local: BookNote[],
  remote: BookNote[],
) {
  const byId = new Map(local.map((note) => [note.id, note]));
  for (const peer of remote) {
    const current = byId.get(peer.id);
    if (!current) continue;
    const { updatedAt: _localTime, ...a } = current;
    const { updatedAt: _peerTime, ...b } = peer;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    const note = incomingNoteWins(current, peer) ? current : peer;
    const contents = JSON.stringify({ bookHash, note });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(contents));
    const id = Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('');
    await service.writeFile('note-recovery/' + id + '.json', 'Data', contents);
  }
}

/**
 * TextFileView loads are asynchronous and Obsidian may start another load (or
 * unload the view) before the previous read resolves.  A read may update the
 * view only while both its file identity and generation are still current.
 */
export function isCurrentFileLoad<T>(
  currentFile: T | null,
  expectedFile: T,
  currentGeneration: number,
  expectedGeneration: number
): boolean {
  return currentFile === expectedFile && currentGeneration === expectedGeneration;
}

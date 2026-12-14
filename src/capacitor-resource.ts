// Android's local WebView handler can advertise a short 206 range but stream
// from its start through EOF. A fresh un-ranged request has an unambiguous origin.
export async function capacitorFile(url: string, size: number): Promise<Blob | undefined> {
  if (!/^https?:\/\/localhost(?::\d+)?\/_capacitor_file_\//i.test(url)) return;
  const response = await window.fetch(url, { cache: "no-store" });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`无法读取本地文件（HTTP ${response.status}）`);
  }
  const file = await response.blob();
  if (file.size !== size) throw new Error(`本地文件读取不完整：应为 ${size} 字节，实际 ${file.size} 字节`);
  return file;
}

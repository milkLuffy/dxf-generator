// 把 PDF 裡指定的頁(0 起算)換成說明圖,頁數不變;原本的掃描圖從檔案裡真的拿掉
export async function blankPages(lib, bytes, indexes, note) {
  const { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFStream, PDFNumber } = lib;
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw new Error('加密的 PDF 不處理');
  const ctx = doc.context, N = s => PDFName.of(s), pages = doc.getPages();
  const image = ctx.register(ctx.stream(note.bytes, { Type: 'XObject', Subtype: 'Image', Width: note.w, Height: note.h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' }));
  for (const i of indexes) {
    const page = pages[i];
    if (!page) throw new Error('頁碼超出範圍');
    const size = page.getSize(), side = page.getRotation().angle % 180 !== 0;
    const W = side ? size.height : size.width, H = side ? size.width : size.height;
    const k = Math.min(W / note.w, H / note.h), w = note.w * k, h = note.h * k;
    const node = page.node;
    ['CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'Annots', 'Thumb', 'Metadata', 'StructParents', 'PieceInfo', 'Group'].forEach(key => node.delete(N(key)));
    node.set(N('Rotate'), PDFNumber.of(0));
    node.set(N('MediaBox'), ctx.obj([0, 0, W, H]));
    node.set(N('Resources'), ctx.obj({ XObject: { Note: image } }));
    node.set(N('Contents'), ctx.register(ctx.stream(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${((W - w) / 2).toFixed(2)} ${((H - h) / 2).toFixed(2)} cm /Note Do Q`)));
  }
  // 從根目錄走一遍,沒人用到的物件(被換掉的圖)刪掉,檔案才會變小
  const seen = new Set(), stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info];
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) { if (!seen.has(o)) { seen.add(o); stack.push(ctx.lookup(o)); } }
    else if (o instanceof PDFDict) o.values().forEach(v => stack.push(v));
    else if (o instanceof PDFArray) o.asArray().forEach(v => stack.push(v));
    else if (o instanceof PDFStream) stack.push(o.dict);
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref)) ctx.delete(ref);
  return { bytes: await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false }), pages: pages.length };
}

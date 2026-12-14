/**
 * Resolve DSH durable image & file attachment blocks (`ctx.get('attachments')`)
 * into prompt-ready base64 images and text handles for external ORAC agents.
 */

const MAX_INLINE_FILE_BYTES = 128 * 1024;
/** Target raw byte cap so base64 data URLs stay safely below 4 MiB / 6 MiB provider limits. */
const REQUEST_IMAGE_TARGET = { width: 2048, height: 2048, maxBytes: 2_800_000 };

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value?.data instanceof Uint8Array) return Buffer.from(value.data.buffer, value.data.byteOffset, value.data.byteLength);
  return null;
}

/**
 * Resolve one DSH `image` content block into either an inline base64 image or
 * a text placeholder when the image was offloaded by compaction.
 */
export async function readImageBlock(attachments, block, signal) {
  if (typeof block?.data === 'string' && block.data.length > 0) {
    return {
      kind: 'image',
      image: {
        type: 'image',
        mimeType: block.mediaType || block.mimeType || 'image/png',
        data: block.data,
        ...(typeof block.name === 'string' && block.name ? { name: block.name } : {}),
      },
    };
  }

  const ref = block?.attachment;
  if (!ref || typeof ref !== 'object') return null;

  const label = typeof ref.name === 'string' && ref.name.trim()
    ? ref.name.trim()
    : (typeof ref.attachmentId === 'string' ? ref.attachmentId : 'image');

  if (block.offloaded === true) {
    let hostPath;
    try { hostPath = attachments?.imageHostPath?.(ref); } catch { /* ignore */ }
    return {
      kind: 'text',
      text: hostPath ? `[图片已卸载: ${label} (${hostPath})]` : `[图片已卸载: ${label}]`,
    };
  }

  if (!attachments) {
    throw new Error('无法读取图片附件：DSH 附件服务不可用。');
  }

  let data = null;
  let mimeType = typeof ref.mediaType === 'string' && ref.mediaType ? ref.mediaType : 'image/png';

  if (typeof attachments.readImageRequest === 'function') {
    try {
      const projected = await attachments.readImageRequest(ref, REQUEST_IMAGE_TARGET, signal);
      data = toBuffer(projected);
      if (typeof projected?.mediaType === 'string' && projected.mediaType) mimeType = projected.mediaType;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (typeof attachments.readImage !== 'function') throw error;
    }
  }

  if (data === null && typeof attachments.readImage === 'function') {
    const stored = await attachments.readImage(ref, signal);
    data = toBuffer(stored);
    if (typeof stored?.ref?.mediaType === 'string' && stored.ref.mediaType) mimeType = stored.ref.mediaType;
    else if (typeof stored?.mediaType === 'string' && stored.mediaType) mimeType = stored.mediaType;
  }

  if (!data || data.length === 0) {
    throw new Error(`无法读取图片附件 ${label} 的内容。`);
  }

  return {
    kind: 'image',
    image: {
      type: 'image',
      mimeType,
      data: data.toString('base64'),
      ...(typeof ref.name === 'string' && ref.name ? { name: ref.name } : {}),
    },
  };
}

/**
 * Resolve one DSH `file` content block into either an inlined UTF-8 text block
 * (for small text files) or a metadata/path reference handle.
 */
export async function readFileBlock(attachments, block, signal, { separateFiles = false } = {}) {
  const att = block?.attachment;
  const name = typeof att?.name === 'string' && att.name.trim()
    ? att.name.trim()
    : (typeof block?.path === 'string' && block.path.trim() ? block.path.trim() : '');
  if (!name) return null;

  // Bridge accepts text files separately from its 12,000-character message.
  const asText = text => separateFiles ? { name, text } : `[附件: ${name}]\n\`\`\`\n${text}\n\`\`\``;
  const canInline = typeof att?.bytes !== 'number' || att.bytes <= MAX_INLINE_FILE_BYTES;
  if (attachments && att && canInline) {
    try {
      if (typeof attachments.readFileStream === 'function') {
        const chunks = [];
        let total = 0;
        let overflow = false;
        for await (const chunk of attachments.readFileStream(att, signal)) {
          const piece = toBuffer(chunk);
          if (!piece) continue;
          total += piece.length;
          if (total > MAX_INLINE_FILE_BYTES) { overflow = true; break; }
          chunks.push(piece);
        }
        if (!overflow && chunks.length > 0) {
          const buf = Buffer.concat(chunks, total);
          if (!buf.includes(0)) {
            return asText(buf.toString('utf8'));
          }
        }
      } else if (att.attachmentId) {
        const reader = attachments.readFile ?? attachments.getFile ?? attachments.read;
        if (typeof reader === 'function') {
          const raw = await reader.call(attachments, att.attachmentId);
          const buf = toBuffer(raw);
          if (buf && buf.length <= MAX_INLINE_FILE_BYTES && !buf.includes(0)) {
            return asText(buf.toString('utf8'));
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      // Fall back to metadata/path reference below.
    }
  }

  let hostPath;
  if (att && typeof attachments?.fileHostPath === 'function') {
    try { hostPath = attachments.fileHostPath(att); } catch { /* ignore */ }
  }
  const size = typeof att?.bytes === 'number' ? ` (${att.bytes} bytes)` : '';
  return hostPath
    ? `[附件文件: ${name}${size}, 路径: ${hostPath}]`
    : `[附件文件: ${name}${size}]`;
}

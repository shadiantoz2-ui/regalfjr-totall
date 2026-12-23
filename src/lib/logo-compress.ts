export const MOSQUE_LOGO_TARGET_MAX_LENGTH = 20_000;
export const MOSQUE_LOGO_COMPRESSED_MAX_LENGTH = 24_000;

export const MOSQUE_LOGO_COMPRESSION_STEPS: ReadonlyArray<{
  maxSide: number;
  quality: number;
}> = [
  { maxSide: 160, quality: 0.72 },
  { maxSide: 128, quality: 0.68 },
  { maxSide: 112, quality: 0.6 },
  { maxSide: 96, quality: 0.52 },
  { maxSide: 80, quality: 0.45 },
  { maxSide: 64, quality: 0.4 },
];

export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return 0;
  const base64 = dataUrl.slice(comma + 1).trim();
  if (!base64) return 0;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function formatDataUrlSizeKb(dataUrl: string): string {
  const bytes = estimateDataUrlBytes(dataUrl);
  if (!bytes) return "";
  const kb = bytes / 1024;
  return kb < 1 ? "أقل من 1 ك.ب" : `${kb.toFixed(kb < 10 ? 1 : 0)} ك.ب`;
}

export function shouldCompressLogoDataUrl(logoUrl: string): boolean {
  const trimmed = logoUrl.trim();
  return (
    /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(trimmed) &&
    trimmed.length > MOSQUE_LOGO_COMPRESSED_MAX_LENGTH
  );
}

async function compressImageElementToTinyDataUrl(img: HTMLImageElement): Promise<string> {
  const srcWidth = img.naturalWidth || img.width || 1;
  const srcHeight = img.naturalHeight || img.height || 1;
  let lastDataUrl = "";

  for (const step of MOSQUE_LOGO_COMPRESSION_STEPS) {
    const scale = Math.min(1, step.maxSide / Math.max(srcWidth, srcHeight));
    const width = Math.max(1, Math.round(srcWidth * scale));
    const height = Math.max(1, Math.round(srcHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("تعذّر معالجة الصورة");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, width, height);

    let dataUrl = canvas.toDataURL("image/webp", step.quality);
    if (!dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/jpeg", step.quality);
    }
    lastDataUrl = dataUrl;
    if (dataUrl.length <= MOSQUE_LOGO_TARGET_MAX_LENGTH) {
      return dataUrl;
    }

    // Fallback: JPEG often beats WebP on flat photographic logos on older engines.
    const jpegUrl = canvas.toDataURL("image/jpeg", Math.max(0.35, step.quality - 0.1));
    if (jpegUrl.length < lastDataUrl.length) {
      lastDataUrl = jpegUrl;
    }
    if (jpegUrl.length <= MOSQUE_LOGO_TARGET_MAX_LENGTH) {
      return jpegUrl;
    }
  }

  if (lastDataUrl && lastDataUrl.length <= MOSQUE_LOGO_COMPRESSED_MAX_LENGTH) {
    return lastDataUrl;
  }
  throw new Error("تعذّر ضغط الشعار إلى حجم صغير جداً، اختر صورة أبسط أو أصغر");
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("تعذّر قراءة الصورة"));
    el.src = src;
  });
}

export async function compressLogoFileToDataUrl(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
    throw new Error("اختر صورة بصيغة PNG أو JPG أو WebP");
  }
  if (file.size > 8 * 1024 * 1024) {
    throw new Error("حجم الصورة كبير جداً (الحد الأقصى 8 ميجابايت قبل الضغط)");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    return await compressImageElementToTinyDataUrl(img);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function compressLogoDataUrl(dataUrl: string): Promise<string> {
  const trimmed = dataUrl.trim();
  if (!/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(trimmed)) {
    return trimmed;
  }
  const img = await loadImage(trimmed);
  return await compressImageElementToTinyDataUrl(img);
}

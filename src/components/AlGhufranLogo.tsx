import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { cn } from "@/lib/utils";

/**
 * How the logo's own backdrop should be treated so it sits cleanly on the site's
 * night-sky background:
 * - "plain": transparent (or unreadable) corners → show it on the site's own deep navy tile.
 * - "dark": near-black backdrop → blend it away (mix-blend lighten) so only the artwork shows.
 * - "solid": light/coloured backdrop → fill the tile with that same colour so the logo
 *   reads as one seamless badge instead of a box inside a box.
 */
type Backdrop = { kind: "plain" } | { kind: "dark" } | { kind: "solid"; color: string };

function detectBackdrop(img: HTMLImageElement): Backdrop {
  try {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return { kind: "plain" };
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 24;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return { kind: "plain" };
    ctx.drawImage(img, 0, 0, 24, 24);
    // Throws for cross-origin images without CORS — handled by the catch below.
    const { data } = ctx.getImageData(0, 0, 24, 24);
    const corners = [
      [1, 1],
      [22, 1],
      [1, 22],
      [22, 22],
    ] as const;
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (const [x, y] of corners) {
      const i = (y * 24 + x) * 4;
      r += data[i]!;
      g += data[i + 1]!;
      b += data[i + 2]!;
      a += data[i + 3]!;
    }
    r /= 4;
    g /= 4;
    b /= 4;
    a /= 4;
    if (a < 200) return { kind: "plain" };
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    // Neutral near-black → blend away. Tinted dark backdrops (e.g. navy) are matched as a
    // solid fill instead, since lighten-blending them would leave a visible box.
    if (luminance < 0.14 && chroma < 0.08) return { kind: "dark" };
    return { kind: "solid", color: `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)})` };
  } catch {
    return { kind: "plain" };
  }
}

/** The original black-backdrop artwork → its transparent gold version, made for the navy theme. */
const LEGACY_LOGO = "5803424054936015492_119_8c006c06.jpg";
const GOLD_LOGO = "/assets/rijal-alfajr-logo-gold.webp";

function upgradeLegacyLogo(src: string | null): string | null {
  return src && src.split("?")[0]!.endsWith(LEGACY_LOGO) ? GOLD_LOGO : src;
}

export function AlGhufranLogo({
  src,
  alt = "شعار المسجد",
  compact = false,
  size,
  className,
  innerClassName,
}: {
  src?: string | null;
  alt?: string;
  compact?: boolean;
  size?: "lg" | "md" | "sm";
  className?: string;
  innerClassName?: string;
}) {
  const resolvedSize = size ?? (compact ? "md" : "lg");
  const cleanSrc = upgradeLegacyLogo(src?.trim() || null);
  const [imgFailed, setImgFailed] = useState(false);
  const [backdrop, setBackdrop] = useState<Backdrop>({ kind: "plain" });
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    setImgFailed(false);
    // Server-rendered or cached images can finish loading before React attaches onLoad.
    const el = imgRef.current;
    setBackdrop(el?.complete && el.naturalWidth ? detectBackdrop(el) : { kind: "plain" });
  }, [cleanSrc]);

  const radius =
    resolvedSize === "sm"
      ? "rounded-xl"
      : resolvedSize === "md"
        ? "rounded-[1.25rem]"
        : "rounded-[1.75rem]";

  const dimensions =
    resolvedSize === "sm"
      ? "size-11"
      : resolvedSize === "md"
        ? "size-[5.25rem]"
        : "size-32 md:size-36";

  const showImage = Boolean(cleanSrc) && !imgFailed;
  const solid = showImage && backdrop.kind === "solid" ? backdrop.color : undefined;

  const handleLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    setBackdrop(detectBackdrop(e.currentTarget));
  };

  return (
    <div
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center select-none",
        dimensions,
        className,
      )}
    >
      {resolvedSize !== "sm" && (
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-4 rounded-full bg-[radial-gradient(circle,color-mix(in_oklab,var(--primary)_16%,transparent)_0%,transparent_70%)] blur-lg"
        />
      )}
      <div
        className={cn(
          "relative size-full overflow-hidden border border-primary/30 shadow-[0_10px_28px_-12px_rgba(0,0,0,0.7)]",
          "bg-[radial-gradient(120%_100%_at_50%_0%,var(--card)_0%,var(--background)_100%)]",
          radius,
          innerClassName,
        )}
        style={solid ? { backgroundColor: solid, backgroundImage: "none" } : undefined}
      >
        {showImage ? (
          <img
            ref={imgRef}
            src={cleanSrc!}
            alt={alt}
            referrerPolicy="no-referrer"
            draggable={false}
            decoding="async"
            onLoad={handleLoad}
            onError={() => setImgFailed(true)}
            className={cn(
              "absolute inset-0 size-full object-contain",
              // Dark backdrops get a touch more breathing room once the black is blended away.
              backdrop.kind === "dark" ? "p-[8%] mix-blend-lighten" : "p-[9%]",
              backdrop.kind === "solid" && "p-[4%]",
            )}
          />
        ) : (
          <svg
            viewBox="0 0 64 80"
            fill="none"
            aria-label={alt}
            className="absolute inset-0 m-auto size-[66%] text-primary"
          >
            <path
              d="M32 7C27.5 11.5 26 16.5 29.5 20.5C25.2 20 22.8 16 24.4 11.4C20.5 13.8 19.6 19.4 22.8 23.2C26.2 27.1 32.8 27.2 36.4 23.4C38.4 21.3 39.2 18.6 38.7 16C37.2 18.8 34.4 20.2 31.8 19.8C30 16.8 30.4 11.8 32 7Z"
              fill="currentColor"
              opacity="0.95"
            />
            <path
              d="M12 42C12 31.5 20.9 25 32 25C43.1 25 52 31.5 52 42V67H12V42Z"
              stroke="currentColor"
              strokeWidth="2.8"
              fill="currentColor"
              fillOpacity="0.14"
            />
            <path
              d="M24 67V50.5C24 46.2 27.6 42.5 32 42.5C36.4 42.5 40 46.2 40 50.5V67"
              stroke="currentColor"
              strokeWidth="2.6"
              fill="currentColor"
              fillOpacity="0.24"
            />
            <path d="M8 67H56" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
          </svg>
        )}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-white/[0.06]"
        />
      </div>
    </div>
  );
}

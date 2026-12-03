import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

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
  const cleanSrc = src?.trim() || null;
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [cleanSrc]);

  const frameRadius =
    resolvedSize === "sm"
      ? "rounded-xl"
      : resolvedSize === "md"
        ? "rounded-[1.25rem]"
        : "rounded-[1.75rem]";

  const innerRadius =
    resolvedSize === "sm"
      ? "rounded-[10.5px]"
      : resolvedSize === "md"
        ? "rounded-[18.5px]"
        : "rounded-[26.5px]";

  const dimensions =
    resolvedSize === "sm"
      ? "w-9 aspect-[4/5]"
      : resolvedSize === "md"
        ? "w-[4.75rem] aspect-[4/5]"
        : "w-28 md:w-36 aspect-[4/5]";

  const showImage = Boolean(cleanSrc) && !imgFailed;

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
          className="pointer-events-none absolute -inset-3 rounded-[2.25rem] bg-[radial-gradient(circle,color-mix(in_oklab,var(--primary)_26%,transparent)_0%,transparent_72%)] blur-md"
        />
      )}
      <div
        className={cn(
          "relative size-full bg-gradient-to-b from-primary/70 via-primary/25 to-primary/55 p-[1.5px] shadow-[0_14px_34px_-10px_rgba(0,0,0,0.82),0_0_26px_-8px_color-mix(in_oklab,var(--primary)_32%,transparent)]",
          frameRadius,
        )}
      >
        <div
          className={cn(
            "relative flex size-full items-center justify-center overflow-hidden bg-[#000a64] p-[6%]",
            innerRadius,
            innerClassName,
          )}
        >
          {showImage ? (
            <img
              src={cleanSrc!}
              alt={alt}
              referrerPolicy="no-referrer"
              draggable={false}
              onError={() => setImgFailed(true)}
              className="relative size-full rounded-[inherit] object-contain drop-shadow-[0_2px_10px_rgba(0,0,0,0.35)]"
            />
          ) : (
            <svg
              viewBox="0 0 64 80"
              fill="none"
              aria-label={alt}
              className="relative size-[74%] text-primary drop-shadow-[0_2px_10px_rgba(0,0,0,0.45)]"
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
            className="pointer-events-none absolute inset-0 shadow-[inset_0_0_18px_rgba(2,7,32,0.55)] ring-1 ring-inset ring-white/10"
          />
        </div>
      </div>
    </div>
  );
}

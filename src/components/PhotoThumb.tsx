import { usePhotoSrc } from "@/hooks/usePhotoSrc";
import { cn } from "@/lib/utils";

/**
 * A photo answer as an image. `value` is an inline data URI or a File Storage
 * reference. While it loads a neutral placeholder stands in; when there is no
 * photo to show, the text "Photo not available" does. With `onOpen`, the image
 * becomes a button that hands the resolved URL to the caller (for a lightbox).
 */
export function PhotoThumb({
  value,
  alt,
  className,
  wrapperClassName,
  onOpen,
}: {
  value: unknown;
  alt: string;
  /** Classes for the image, or for the placeholder standing in for it. */
  className?: string;
  /** Classes for the button wrapper, used only when `onOpen` is set. */
  wrapperClassName?: string;
  onOpen?: (src: string) => void;
}) {
  const src = usePhotoSrc(value);
  if (src === undefined) {
    return (
      <div
        aria-busy="true"
        className={cn("h-24 w-32 rounded-lg bg-muted/40 animate-pulse", className)}
      />
    );
  }
  if (src === null) {
    return <span className="text-xs text-muted-foreground italic">Photo not available</span>;
  }
  const img = <img src={src} alt={alt} loading="lazy" className={className} />;
  if (!onOpen) return img;
  return (
    <button type="button" onClick={() => onOpen(src)} className={wrapperClassName}>
      {img}
    </button>
  );
}

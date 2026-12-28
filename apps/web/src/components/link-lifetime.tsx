"use client";

import { useId } from "react";
import { LINK_DAYS, type LinkDays } from "@/lib/links";

/** How long a new share or report link works. */
export function LinkLifetime({
  value,
  onChange,
}: {
  value: LinkDays;
  onChange: (days: LinkDays) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-sm" style={{ color: "var(--hl-mist)" }}>
        Link works for
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => {
          const days = LINK_DAYS.find((d) => d === Number(e.target.value));
          if (days) onChange(days);
        }}
        className="rounded-[var(--radius-control)] border px-2 py-1.5 text-sm text-[var(--hl-cream)]"
        style={{ borderColor: "var(--hl-border)", background: "var(--hl-input)" }}
      >
        {LINK_DAYS.map((days) => (
          <option key={days} value={days}>
            {days} days
          </option>
        ))}
      </select>
    </div>
  );
}

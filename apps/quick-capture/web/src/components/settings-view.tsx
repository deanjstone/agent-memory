import * as React from "react";
import { ArrowLeftIcon, CheckIcon } from "lucide-react";

import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { FONTS, type Font } from "@/lib/font-preference";

export const FONT_LABELS: Record<Font, string> = {
  default: "IBM Plex Sans",
  aspekta: "Aspekta + Azeret Mono",
};

interface SettingsViewProps {
  font: Font;
  onFontChange: (font: Font) => void;
  onBack: () => void;
}

export function SettingsView({ font, onFontChange, onBack }: SettingsViewProps) {
  const headingId = React.useId();
  const radioRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const onRadioKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowRight" && event.key !== "ArrowUp" && event.key !== "ArrowLeft") {
      return;
    }
    event.preventDefault();
    const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + delta + FONTS.length) % FONTS.length;
    onFontChange(FONTS[nextIndex]);
    radioRefs.current[nextIndex]?.focus();
  };

  return (
    <>
      <PageHeader
        title="Settings"
        className="flex-row items-center justify-between px-1"
        actions={
          <Button
            type="button"
            variant="ghost"
            onClick={onBack}
            className="min-h-11 gap-1.5 px-3 text-base"
          >
            <ArrowLeftIcon aria-hidden="true" />
            Back
          </Button>
        }
      />

      <Card>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <h2 id={headingId} className="text-base font-semibold tracking-tight">
              Font
            </h2>
            <p className="text-sm text-muted-foreground">
              Saved on this device and shared by every app on it.
            </p>
          </div>

          <div role="radiogroup" aria-labelledby={headingId} className="flex flex-col gap-2">
            {FONTS.map((option, index) => {
              const selected = option === font;
              return (
                <button
                  key={option}
                  ref={(node) => {
                    radioRefs.current[index] = node;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => {
                    if (!selected) onFontChange(option);
                  }}
                  onKeyDown={(event) => onRadioKeyDown(event, index)}
                  className={
                    "flex min-h-11 w-full items-center justify-between gap-3 rounded-lg border px-3 text-left text-base font-medium transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 " +
                    (selected
                      ? "border-primary bg-muted text-foreground"
                      : "border-border bg-background text-foreground hover:bg-muted/60")
                  }
                >
                  {/* Scoping data-font renders each option label in its own typeface. */}
                  <span {...(option === "default" ? {} : { "data-font": option })}>
                    {FONT_LABELS[option]}
                  </span>
                  {selected ? (
                    <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </CardContent>
      </Card>
    </>
  );
}

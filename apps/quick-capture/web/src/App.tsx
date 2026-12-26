import * as React from "react";
import { SettingsIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { SettingsView } from "@/components/settings-view";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useFontPreference } from "@/hooks/use-font-preference";
import { useThemePreference } from "@/hooks/use-theme-preference";
import { themeCookieDomain } from "@/lib/theme-cookie-domain";
import { CaptureError, loadRepos, postCapture } from "@/api";
import type { CaptureType, MemoryType, Vault } from "@/api";

type Status =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "ok" }
  | { kind: "error"; message: string };

interface Option {
  value: string;
  label: string;
}

const TYPES: Option[] = [
  { value: "idea", label: "Idea" },
  { value: "task", label: "Task" },
  { value: "bug", label: "Bug" },
  { value: "memory", label: "Memory" },
];

const MEMORY_TYPES: Option[] = [
  { value: "fact", label: "Fact" },
  { value: "preference", label: "Preference" },
  { value: "pattern", label: "Pattern" },
  { value: "decision", label: "Decision" },
  { value: "tension", label: "Tension" },
  { value: "question", label: "Question" },
  { value: "methodology", label: "Methodology" },
  { value: "reference", label: "Reference" },
];

const VAULTS: Option[] = [
  { value: "cortex", label: "Cortex" },
  { value: "context", label: "Context" },
];

/** The server's sentinel for "no repo"; mapped to undefined before POST. */
const NO_REPO = "none";

/** A text field's value; a File entry (not produced by this form) reads as empty. */
const formText = (data: FormData, name: string): string => {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
};

/**
 * The registry sizes controls for pointer input (Input is h-8, SelectTrigger
 * data-[size=default]:h-8). This is a phone-first form, so bump to a 44px target.
 * The select override must carry the same data-[size] variant as the component's
 * own rule, or tailwind-merge cannot dedupe it and the h-8 wins on specificity.
 */
const CONTROL = "h-11 w-full text-base";
const SELECT_CONTROL = "w-full text-base data-[size=default]:h-11";

interface FieldProps {
  id: string;
  name: string;
  label: React.ReactNode;
  options: Option[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
}

function SelectField({ id, name, label, options, value, onValueChange, disabled }: FieldProps) {
  // SelectValue renders the raw value unless given a formatter, so map to labels.
  const labels = React.useMemo(
    () => Object.fromEntries(options.map((o) => [o.value, o.label])),
    [options],
  );

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        name={name}
        value={value}
        onValueChange={(next) => onValueChange(String(next ?? ""))}
        disabled={disabled}
      >
        <SelectTrigger id={id} className={SELECT_CONTROL}>
          <SelectValue>{(value: string | null) => (value ? labels[value] : "")}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function App() {
  const cookieDomain = themeCookieDomain(window.location.hostname);
  // No theme controls here, but the hook applies the stored choice and follows the
  // system light/dark setting while the mode is "system".
  useThemePreference({ cookieDomain });
  const { font, setFont } = useFontPreference({ cookieDomain });

  const [view, setView] = React.useState<"capture" | "settings">("capture");
  const [repos, setRepos] = React.useState<Option[]>([]);
  const [status, setStatus] = React.useState<Status>({ kind: "idle" });
  const [captureType, setCaptureType] = React.useState("idea");
  const [memoryType, setMemoryType] = React.useState("fact");
  const [vault, setVault] = React.useState("cortex");

  // Memory captures are stored through the context vault's memory path, so the
  // server rejects any other vault for them.
  const isMemory = captureType === "memory";
  const [repo, setRepo] = React.useState(NO_REPO);

  React.useEffect(() => {
    loadRepos()
      .then((names) => setRepos(names.map((n) => ({ value: n, label: n }))))
      .catch(() => setRepos([{ value: NO_REPO, label: NO_REPO }]));
  }, []);

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (status.kind === "saving") return;

    const form = event.currentTarget;
    const data = new FormData(form);
    setStatus({ kind: "saving" });

    try {
      await postCapture({
        title: formText(data, "title"),
        body: formText(data, "body"),
        capture_type: captureType as CaptureType,
        candidate_type: isMemory ? (memoryType as MemoryType) : undefined,
        vault: isMemory ? "context" : (vault as Vault),
        repo: repo === NO_REPO || repo === "" ? undefined : repo,
      });
      // form.reset() clears the native inputs but not a Base UI select, so the
      // selects are reset explicitly alongside it.
      form.reset();
      setCaptureType("idea");
      setMemoryType("fact");
      setVault("cortex");
      setRepo(NO_REPO);
      setStatus({ kind: "ok" });
    } catch (error) {
      setStatus({
        kind: "error",
        message:
          error instanceof CaptureError
            ? error.message
            : "Network error — check you're on Tailscale.",
      });
    }
  };

  const saving = status.kind === "saving";

  return (
    <main className="mx-auto flex max-w-md flex-col gap-4 pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
      {view === "settings" ? (
        <SettingsView font={font} onFontChange={setFont} onBack={() => setView("capture")} />
      ) : (
        <>
          <PageHeader
            title="Quick Capture"
            className="flex-row items-center justify-between px-1"
            actions={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Settings"
                onClick={() => setView("settings")}
                className="min-h-11 min-w-11"
              >
                <SettingsIcon aria-hidden="true" className="size-5" />
              </Button>
            }
          />

          <Card>
            <CardContent>
              <form onSubmit={onSubmit} className="flex flex-col gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="title">Title</Label>
                  <Input id="title" name="title" required autoFocus className={CONTROL} />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="body">Idea</Label>
                  <Textarea id="body" name="body" required rows={5} className="text-base" />
                </div>

                <SelectField
                  id="capture_type"
                  name="capture_type"
                  label="Type"
                  options={TYPES}
                  value={captureType}
                  onValueChange={setCaptureType}
                />

                {isMemory && (
                  <SelectField
                    id="candidate_type"
                    name="candidate_type"
                    label="Memory type"
                    options={MEMORY_TYPES}
                    value={memoryType}
                    onValueChange={setMemoryType}
                  />
                )}

                <SelectField
                  id="vault"
                  name="vault"
                  label="Vault"
                  options={VAULTS}
                  value={isMemory ? "context" : vault}
                  onValueChange={setVault}
                  disabled={isMemory}
                />

                <SelectField
                  id="repo"
                  name="repo"
                  label={
                    <>
                      Repo <span className="text-muted-foreground font-normal">(optional)</span>
                    </>
                  }
                  options={repos.length ? repos : [{ value: NO_REPO, label: "Loading…" }]}
                  value={repo}
                  onValueChange={setRepo}
                />

                <Button type="submit" size="lg" disabled={saving} className="mt-1 h-12 text-base">
                  {saving ? "Capturing…" : "Capture"}
                </Button>

                <p
                  role="status"
                  aria-live="polite"
                  className={
                    "min-h-6 text-sm " +
                    (status.kind === "error" ? "text-destructive" : "text-muted-foreground")
                  }
                >
                  {status.kind === "ok" && "Captured."}
                  {status.kind === "error" && status.message}
                </p>
              </form>
            </CardContent>
          </Card>
        </>
      )}
    </main>
  );
}

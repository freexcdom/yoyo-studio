import { T, useGT } from "gt-react";

import { UPSTREAM_PRIVACY_POLICY_URL } from "../legalLinks";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function TelemetryGuideDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Yoyo Studio telemetry guide")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Product usage telemetry and relay connection traces are off by default in Yoyo Studio.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm leading-relaxed text-foreground">
            <section className="space-y-1.5">
              <h3 className="font-medium text-foreground">{gt("Off by default")}</h3>
              <p className="text-muted-foreground">
                <T>
                  Yoyo Studio does not send product usage events or relay connection traces unless
                  you explicitly opt in. Routine product usage events do not include your prompts,
                  responses, code, file contents, authentication tokens, or conversation IDs. The
                  only exception is optional agent feedback, which is off by default: Automatic mode
                  can send brief bug reports without conversation text, while including conversation
                  text always requires your explicit approval.
                </T>
              </p>
            </section>
            <section className="space-y-1.5">
              <h3 className="font-medium text-foreground">{gt("How to opt in (optional)")}</h3>
              <p className="text-muted-foreground">
                <T>
                  To opt in from the server or desktop app, set{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                    T3CODE_TELEMETRY_ENABLED=true
                  </code>{" "}
                  before starting it. Browser builds stay off unless compiled with{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                    VITE_T3CODE_TELEMETRY_ENABLED=true
                  </code>
                  . An administrator managed policy can also force telemetry off and overrides
                  environment opt-in.
                </T>
              </p>
            </section>
            <section className="space-y-1.5">
              <h3 className="font-medium text-foreground">
                {gt("Optional upstream T3 Tools services")}
              </h3>
              <p className="text-muted-foreground">
                <T>
                  If you choose to enable optional upstream T3 Connect hosted relay or mobile
                  notification services, those hosted services are governed by the{" "}
                  <a
                    className="underline decoration-current/40 underline-offset-2 hover:text-foreground"
                    href={UPSTREAM_PRIVACY_POLICY_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    upstream T3 Tools privacy policy
                  </a>
                  .
                </T>
              </p>
            </section>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button size="sm" variant="outline" />}>
            <T>Close</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

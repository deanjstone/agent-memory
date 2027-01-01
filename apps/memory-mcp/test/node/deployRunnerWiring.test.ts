// .github/workflows/deploy.yml: the wsl2 install job's runner is chosen by the repo
// variable DEPLOY_HOST (agent-memory#36). Unset or `wsl2` keeps [self-hosted, wsl2-deploy];
// `laptop` uses [self-hosted, laptop-deploy]. These are wiring checks on the workflow text:
// they read the file, not a live Actions run.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const DEPLOY_WORKFLOW = new URL("../../../../.github/workflows/deploy.yml", import.meta.url);

const WSL2_RUNNER_EXPRESSION =
  "runner: ${{ vars.DEPLOY_HOST == 'laptop' && fromJSON('[\"self-hosted\",\"laptop-deploy\"]') || fromJSON('[\"self-hosted\",\"wsl2-deploy\"]') }}";

const KNOWN_SELF_HOSTED_LABEL_SETS = [
  "[self-hosted, homelab, deploy]",
  "[self-hosted, wsl2-deploy]",
  "[self-hosted, laptop-deploy]",
];

describe("deploy workflow runner choice (DEPLOY_HOST)", () => {
  it("picks the wsl2 install runner from the DEPLOY_HOST variable", async () => {
    const workflow = await readFile(DEPLOY_WORKFLOW, "utf8");

    expect(workflow).toContain(WSL2_RUNNER_EXPRESSION);
  });

  it("passes the laptop host to install-units on the laptop runner, and wsl2 everywhere else", async () => {
    const workflow = await readFile(DEPLOY_WORKFLOW, "utf8");

    expect(workflow).toContain("- host: ${{ vars.DEPLOY_HOST == 'laptop' && 'laptop' || 'wsl2' }}");
    expect(workflow).toContain('bash deploy.sh install-units "$HOST_KIND"');
  });

  it("keeps the wsl2 runner label as the default, so an unset variable changes nothing", async () => {
    const workflow = await readFile(DEPLOY_WORKFLOW, "utf8");

    expect(workflow).toContain("fromJSON('[\"self-hosted\",\"wsl2-deploy\"]')");
    expect(workflow).not.toMatch(/runner: \[self-hosted, laptop-deploy\]/);
  });

  it("names no self-hosted runner label outside the known sets", async () => {
    const workflow = await readFile(DEPLOY_WORKFLOW, "utf8");
    const literalLabelSets = [...workflow.matchAll(/\[self-hosted[^\]]*\]/g)].map((match) => match[0]);

    for (const labelSet of literalLabelSets) {
      expect(KNOWN_SELF_HOSTED_LABEL_SETS).toContain(labelSet);
    }
  });

  it("names no self-hosted runner label outside the known sets inside fromJSON", async () => {
    const workflow = await readFile(DEPLOY_WORKFLOW, "utf8");
    const fromJsonPayloads = [...workflow.matchAll(/fromJSON\('(\[[^']*\])'\)/g)].map((match) => match[1]);

    expect(fromJsonPayloads.length).toBeGreaterThan(0);
    for (const payload of fromJsonPayloads) {
      const labels = JSON.parse(payload) as string[];
      const labelSet = `[${labels.join(", ")}]`;

      expect(KNOWN_SELF_HOSTED_LABEL_SETS).toContain(labelSet);
    }
  });

  it("keeps the triggers, the deploy-only ref check and the concurrency group", async () => {
    const workflow = await readFile(DEPLOY_WORKFLOW, "utf8");

    expect(workflow).toContain("branches: [deploy]");
    expect(workflow).toContain("github.ref == 'refs/heads/deploy'");
    expect(workflow).toContain("group: agent-memory-deploy");
    expect(workflow).toContain("cancel-in-progress: false");
  });
});

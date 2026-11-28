# HoReCa One — experiment-only development

Owner-approved workflow (2026-11-28):

- Use `experiment/horeca-one-ui-lab` for all new HoReCa One development, experiments, edits and prototypes by default. Do not write to `main` or other production branches.
- Do not merge, promote to the existing ERP production project, change live services or publish customer installers without the owner's explicit final approval. Approval of a preview is not merge authorization.
- Keep test data, credentials, backend services, payment processing and messaging isolated from production. The current prototype is in-memory only and blocks outbound connections.
- Maintain a single interface baseline unless the owner requests a new alternative; the five V0.1 experimental themes have been removed from the UI Lab, not from the original ERP.
- The owner primarily reviews on a phone. Every completed change must include a clickable, verified mobile-accessible preview link and a concise list of changes and tests. Stable lab URL: https://horeca-one-ui-lab-inkthread.vercel.app
- Deploy only to the separate `horeca-one-ui-lab` Vercel project (never the existing ERP project). Verify HTTP response and expected version, and compare the branch with `main`. The current standalone lab is not the full integrated ERP.
- Document remaining limitations and get explicit approval before any merge.

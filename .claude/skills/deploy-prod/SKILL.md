---
name: deploy-prod
description: Promote main to prod and trigger a production release. Never run this on your own judgment — only when the user explicitly types /deploy-prod.
disable-model-invocation: true
---
1. Confirm the working tree is clean (`git status`) and that you're not already mid-task on something else. If the tree is dirty, stop and ask the user what to do with the uncommitted changes before touching branches.
2. `git checkout prod && git fetch origin && git merge main --ff-only`
   Fast-forward only. If this fails, `prod` has diverged from what this flow expects (someone pushed to it outside `/deploy-prod`, or `main` has moved in a way that isn't a clean ancestor) — stop and tell the user. Do not force-merge or force-push to resolve it.
3. `git push origin prod`
4. Amplify auto-build for the `prod` branch is OFF by design — a push alone does not deploy anything. Tell the user the actual release trigger is manual:
   - Amplify Console → the app → `prod` branch → "Redeploy this version", or
   - `aws amplify start-job --app-id <id> --branch-name prod --job-type RELEASE` once AWS CLI credentials are valid.
5. Switch back to `main` (`git checkout main`) when done so the working session isn't left on `prod`.

import { runLocalCampaign } from '../../src/local-campaign.js';
import { organization, project } from '../../src/local-campaign-quality.js';

const [, , directory, mode] = process.argv;
if (!directory || !['interrupt', 'resume'].includes(mode)) throw new Error('Invalid test worker arguments');
const result = await runLocalCampaign({ directory, config: { organization, project, token: 'test-only' },
  propose: async () => {
    if (mode !== 'interrupt') throw new Error('unexpected duplicate adapter request');
    process.send?.('dispatch-marker-saved');
    // Keep this actual worker alive until the parent kills it. No provider is contacted.
    await new Promise<void>(() => setInterval(() => {}, 1000));
    throw new Error('unreachable');
  },
  quality: { launch: async () => { throw new Error('unexpected scan'); }, complete: async () => { throw new Error('unexpected query'); } },
});
process.send?.(result);
process.disconnect?.();

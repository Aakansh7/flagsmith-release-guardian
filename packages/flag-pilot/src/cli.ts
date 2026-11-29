import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { ExperimentLabService } from '@release-guardian/experiment-lab';
import { FlagPilotService } from './approval-gate.js';

async function main() {
  const lab = new ExperimentLabService();
  const pilot = new FlagPilotService();

  try {
    const proposal = await pilot.createProposal(lab);
    console.log('\n=== FlagPilot Release Proposal (Development Only) ===');
    console.log(JSON.stringify(proposal, null, 2));

    if (!proposal.requiresHumanApproval) {
      console.log('\nNo Flagsmith mutation recommended right now.');
      return;
    }

    const rl = readline.createInterface({ input, output });
    const answer = await rl.question('\nApprove and execute this Development mutation? [y/N]: ');
    rl.close();

    if (answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes') {
      const executed = await pilot.approveAndExecute(proposal.id, {
        approvedByHuman: true,
        note: 'Approved in FlagPilot CLI',
      });
      console.log('\n=== Executed Successfully ===');
      console.log(JSON.stringify(executed.executionResult, null, 2));
    } else {
      const rejected = pilot.rejectProposal(proposal.id, 'Declined in FlagPilot CLI');
      console.log('\nProposal rejected. Zero Flagsmith mutations executed:', rejected.status);
    }
  } finally {
    await lab.close();
  }
}

main().catch((err) => {
  console.error('FLAGPILOT_ERROR:', err instanceof Error ? err.message : err);
  process.exit(1);
});

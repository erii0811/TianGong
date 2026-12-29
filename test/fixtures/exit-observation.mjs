import {expectedOfficial} from '../../scripts/release-attestation.mjs';
export function exitObservation(signature, gpuMode, wrapperSHA256) {
  const sequences = [
    [true, ...Array(20).fill([false, true]).flat()], [true, false], [false, true],
  ];
  const attempts = sequences.map((seq, i) => {
    let drains = 0;
    const states = seq.map(on => {
      if (!on && i !== 2) drains++;
      return { step: on ? 'mounted' : 'disposed', count: on ? 10 : 0, tools: on ? 10 : 0,
        knowledge:on, official:on?[...expectedOfficial]:[], panelErrors:0, ...(on&&{themes:['light','dark']}),
        style: on ? 1 : i === 2 ? null : 0, errors: 0, drains, projection: on };
    });
    return { gpuMode, primaryKilled:true, present:true, killMs:150000, journal:["started","workspace-ready"], enabled: i !== 2, finished: true, protocolSame: true, idle: true, isolated: true,
      observations: [{ step: 'host' }, { step: 'client' }, ...states, { step: 'done' }] };
  });
  const timeline = [1, 2, 3].map(primary => ({ primary, exitMs: 150000, gpus: [{ bornMs: 1, endMs: 150100, glDisabled: false, assisted: false }] }));
  return { signature, wrapperSHA256, exitCode: 0, attempts,
    launcher: { gpuMode, signature, cycles: 20, desktop: true, crashRestart: true, disabledRestart: true,
      clean: true, preexisting: 2, remaining: 2 },
    verdict: { noAssist: true, gpuMode, observedPrimaries: 3, observedGpu: 3, nativeGpu: true, primaryOnly: true,
      gpuAssists: 0, unattendedClean: true, launcherExit: 0, late: 0, timeline } };
}

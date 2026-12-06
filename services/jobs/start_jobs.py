"""Start the Jobs supervisor on the CPUs its single native child will inherit."""

import os
import sys

from eolab_infrastructure.worker_cpus import configured_worker_cpu_masks

if __name__ == "__main__":
    cpu_masks = configured_worker_cpu_masks(1)
    if cpu_masks:
        os.sched_setaffinity(0, cpu_masks[0])
    os.execvp(sys.argv[1], sys.argv[1:])

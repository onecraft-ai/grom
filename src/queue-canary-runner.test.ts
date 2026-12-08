import { speculativeQueueScenario } from "./queue-runner-test-helper.js";

speculativeQueueScenario("preempt");
speculativeQueueScenario("opt_out");
speculativeQueueScenario("bisect");
speculativeQueueScenario("bisect_eight");
speculativeQueueScenario("interaction");
speculativeQueueScenario("retry");
speculativeQueueScenario("missing");
speculativeQueueScenario("min_wait");
speculativeQueueScenario("min_wait_full");

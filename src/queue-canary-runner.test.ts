import { speculativeQueueScenario } from "./queue-runner-test-helper.js";

speculativeQueueScenario("preempt");
speculativeQueueScenario("opt_out");
speculativeQueueScenario("bisect");
speculativeQueueScenario("interaction");
speculativeQueueScenario("retry");
speculativeQueueScenario("missing");

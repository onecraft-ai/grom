-- Data exported from a ledger written by GROM v0.19.0.
-- Load after creating the published queue schema through migration 0006.
INSERT INTO "schema_migrations" VALUES(1,'initial','sha256:6baba6ebc269fcbeb48858c0bddfedff05205c0d142387b9af330e191fc8bfa1',1000);
INSERT INTO "schema_migrations" VALUES(2,'github_pause','sha256:7ea41a36dab337de9ccbe63b0d01922cdef0c69967b378cd20bbc945036b2117',1000);
INSERT INTO "schema_migrations" VALUES(3,'observation_timing','sha256:fb5219ba9f9424033d62770ab4c7d65cc4bfdf2ae13cb0e5a55a46b88b95214c',1000);
INSERT INTO "schema_migrations" VALUES(4,'queue_deliveries','sha256:7fb1b50296a0296b5ee5a66774c33b3eb54cf7dbb1e1621fb4db6103ce54b377',1000);
INSERT INTO "schema_migrations" VALUES(5,'queue_outbox','sha256:93a85baabdb364c3dcc017f1b1204a7d2469862a7ceb43aadb126dcd7ff4e03e',1000);
INSERT INTO "schema_migrations" VALUES(6,'queue_pending_refs','sha256:be90728a3566936f29e2f1110204b3bd95238903d7dc80fbb7225d7700d59ed7',1000);
INSERT INTO "queue_events" VALUES(1,'release-1000','20002','pr_observed','{"baseRef":"main","draft":false,"headSha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","laneKey":"global","prNumber":7,"priority":0,"readiness":"eligible","readinessReason":null}','sha256:2afeaa496d6c53a16d5f06c6f296f612f6e1f3c956e60996ac593e700ed49007',1000,1);
INSERT INTO "queue_events" VALUES(2,'release-2000','20002','batch_assembly_started','{"attemptKind":"speculative","authorDateMs":2000,"baseSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","batchId":"release-batch","depth":0,"laneKey":"global","memberItemIds":["20002:7:1"],"parentBatchId":null,"scenarioId":"active","targetRef":"main"}','sha256:c5939b037f01653eb8224c765d2ead59e6aafa76cd3c0a7c44aa6e16e61c15ad',2000,0);
INSERT INTO "queue_events" VALUES(3,'release-2100','20002','batch_built','{"batchId":"release-batch","batchSha":"cccccccccccccccccccccccccccccccccccccccc","ortDurationMs":42,"treeSha":"dddddddddddddddddddddddddddddddddddddddd"}','sha256:117832e10445bf324ea9ea4e9183b9f7bebe5d8e40a19f11074876a833617768',2100,0);
INSERT INTO "queue_events" VALUES(4,'release-2200','20002','batch_testing_started','{"batchId":"release-batch"}','sha256:8fe000a640aeab598d62736b01f7a6b87e79bea80601e87fe385969d68fcb907',2200,0);
INSERT INTO "queue_events" VALUES(5,'release-2300','20002','batch_checks_passed','{"batchId":"release-batch"}','sha256:8fe000a640aeab598d62736b01f7a6b87e79bea80601e87fe385969d68fcb907',2300,0);
INSERT INTO "queue_events" VALUES(6,'release-2400','20002','batch_landing_started','{"batchId":"release-batch"}','sha256:8fe000a640aeab598d62736b01f7a6b87e79bea80601e87fe385969d68fcb907',2400,0);
INSERT INTO "queue_items" VALUES('20002:7:1','20002',7,1,'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','main','batched','global',0,1000,1000,0,3,NULL,NULL,1);
INSERT INTO "queue_batches" VALUES('release-batch','20002','main','active','speculative','global',NULL,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','dddddddddddddddddddddddddddddddddddddddd','cccccccccccccccccccccccccccccccccccccccc','landing',5,1,0,2000,42,2000,NULL,NULL,0);
INSERT INTO "queue_batch_members" VALUES('release-batch','20002:7:1',0,'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','pending');
INSERT INTO "queue_transitions" VALUES(1,1,'item','20002:7:1',NULL,'observed',NULL,1000);
INSERT INTO "queue_transitions" VALUES(2,1,'item','20002:7:1','observed','queued',NULL,1000);
INSERT INTO "queue_transitions" VALUES(3,2,'batch','release-batch',NULL,'assembling',NULL,2000);
INSERT INTO "queue_transitions" VALUES(4,2,'item','20002:7:1','queued','batched',NULL,2000);
INSERT INTO "queue_transitions" VALUES(5,3,'batch','release-batch','assembling','built',NULL,2100);
INSERT INTO "queue_transitions" VALUES(6,4,'batch','release-batch','built','testing',NULL,2200);
INSERT INTO "queue_transitions" VALUES(7,5,'batch','release-batch','testing','passed',NULL,2300);
INSERT INTO "queue_transitions" VALUES(8,6,'batch','release-batch','passed','landing',NULL,2400);
INSERT INTO "queue_outbox" VALUES('land:20002:release-batch','20002','release-batch','land_ref','refs/heads/main','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','cccccccccccccccccccccccccccccccccccccccc','{"mode":"speculative","members":[{"prNumber":7,"headSha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}','sha256:6ac4e76dd8fc511913bc682ec25a3b4f3176b4fec814de21370272c711490388','receipt_pending',NULL,2500,2600,NULL);
INSERT INTO "queue_pending_refs" VALUES('release-batch');
PRAGMA user_version = 6;

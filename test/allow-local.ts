import { setTestOriginForTests } from "../src/security/url.ts";

const origin = process.env["DOCSNAP_TEST_ORIGIN"];
if (origin) setTestOriginForTests(origin);

import {expect,it} from "vitest";
import {kubernetesProviderConfigSchema as schema} from "../../src/types.js";
it("reads unset legacy lease priority without relaxing explicit names",()=>{
  const config = {inCluster:true};
  expect(schema.parse({...config,priorityClassName:null}).priorityClassName).toBeUndefined();
  expect(schema.parse({...config,priorityClassName:"build"}).priorityClassName).toBe("build");
  expect(schema.safeParse({...config,priorityClassName:""}).success).toBe(false);
});

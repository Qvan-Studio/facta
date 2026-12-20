import { beforeEach, describe, expect, it } from "vitest";
import { trustFieldsFor } from "../../../src/core/op/header.ts";
import {
  deviceAdd,
  deviceRemove,
  expire,
  forget,
  groupSetting,
  keyEpoch,
  pin,
  recoveryRotate,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  testDeviceId,
  touch,
  trim,
} from "../../support/ops.ts";

const ID = "017f22e2-79b0-7001-8203-040506070809";
const OTHER = "017f22e2-79b0-7002-8203-040506070809";
const dev = testDeviceId("subject");

beforeEach(resetOpBuilders);

describe("trustFieldsFor", () => {
  it("returns type and subject for DeviceAdd", () => {
    expect(trustFieldsFor(deviceAdd(dev).structure)).toEqual({ trustType: "device-add", subjectKey: dev });
  });

  it("returns type and subject for DeviceRemove", () => {
    expect(trustFieldsFor(deviceRemove(dev).structure)).toEqual({ trustType: "device-remove", subjectKey: dev });
  });

  it("returns the new recovery signing key as subject for RecoveryRotate", () => {
    expect(trustFieldsFor(recoveryRotate(dev).structure)).toEqual({
      trustType: "recovery-rotate",
      subjectKey: dev,
    });
  });

  it("returns only the type for KeyEpoch, with no subjectKey key at all", () => {
    const fields = trustFieldsFor(keyEpoch([dev]).structure);
    expect(fields).toEqual({ trustType: "key-epoch" });
    expect("subjectKey" in fields).toBe(false);
  });

  it("returns an empty object for every other type", () => {
    const others = [
      remember().structure,
      revise(ID).structure,
      supersede(ID, OTHER).structure,
      forget(ID, [ID]).structure,
      pin(ID, true).structure,
      touch(ID, "used").structure,
      expire(ID, 0).structure,
      groupSetting("trim").structure,
      trim(ID).structure,
    ];
    expect(others).toHaveLength(9);
    for (const structure of others) {
      expect(trustFieldsFor(structure)).toEqual({});
      expect(Object.keys(trustFieldsFor(structure))).toEqual([]);
    }
  });
});

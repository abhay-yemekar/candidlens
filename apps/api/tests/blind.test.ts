import { describe, expect, it } from "vitest";
import { blindNote, blindProfile, blindQuery } from "../src/blind.js";

describe("blindProfile", () => {
  it("masks contact details at any depth and keeps dates", () => {
    const work = { name: "Acme", startDate: "2019-03-01", summary: "See https://ana.dev" };
    expect(blindProfile({ name: "Ana", work: [work], skills: ["Go"] })).toEqual({
      work: [{ ...work, summary: `See ${"■".repeat("https://ana.dev".length)}` }],
      skills: ["Go"],
    });
    expect(blindProfile(null)).toBeNull();
  });
});

describe("blindNote", () => {
  it("masks each part of the name in any letter case, as whole words", () => {
    expect(blindNote("Ana fits. ANA LI and ana, not Anabel.", "Ana Li")).toBe(
      "■■■ fits. ■■■ ■■ and ■■■, not Anabel.",
    );
    expect(blindNote("प्रिया ने टीम बनाई", "प्रिया शर्मा")).toBe("■■■■■■ ने टीम बनाई");
  });

  it("masks contact details when no name was read", () => {
    expect(blindNote("Mail ana@x.io", null)).toBe("Mail ■■■■■■■■");
  });
});

describe("blindQuery", () => {
  it("drops names and contact details and keeps the rest", () => {
    expect(blindQuery("Did ana li use Kafka?", ["Ana Li", null])).toBe("Did use Kafka?");
    expect(blindQuery("kafka c++", ["Ana Li"])).toBe("kafka c++");
  });

  it("is empty when only a person was asked for", () => {
    for (const q of ["Ana Li?", "ana@x.io", "ana_li"]) expect(blindQuery(q, ["Ana Li"])).toBe("");
  });
});

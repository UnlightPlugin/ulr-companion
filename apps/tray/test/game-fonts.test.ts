import { describe, expect, it } from "vitest";
import { fontFilesIn, parseSteamLibraries } from "../src/game-fonts.js";

const VDF = `"libraryfolders"
{
	"0"
	{
		"path"		"C:\\\\Program Files (x86)\\\\Steam"
		"label"		""
		"apps" { "228980" "393406" }
	}
	"1"
	{
		"path"		"E:\\\\SteamLibrary"
	}
}`;

describe("遊戲字型在哪", () => {
  it("收藏庫清單：一行一個，反斜線還原", () => {
    expect(parseSteamLibraries(VDF)).toEqual([
      "C:\\Program Files (x86)\\Steam",
      "E:\\SteamLibrary",
    ]);
    expect(parseSteamLibraries("")).toEqual([]);
  });

  it("用第一個真的有字型的收藏庫；少的那幾個不列，都沒有就是空的", () => {
    const dir = "E:\\SteamLibrary\\steamapps\\common\\UNLIGHTRevive\\resources\\app.asar\\fonts\\";
    const files = new Set([`${dir}BradleyGratis.otf`, `${dir}SourceHanSerif-Bold.ttc`]);
    expect(fontFilesIn(parseSteamLibraries(VDF), (p) => files.has(p))).toEqual({
      BradleyGratis: `${dir}BradleyGratis.otf`,
      font_bold: `${dir}SourceHanSerif-Bold.ttc`,
    });
    expect(fontFilesIn(["E:\\SteamLibrary"], () => false)).toEqual({});
  });
});

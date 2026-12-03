import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteForward, moveRight } from "../core/editor.js";

test("deleteForward lets the host binding run without a live editor", () => {
  assert.equal(deleteForward(null), false);
  assert.equal(deleteForward(undefined), false);
});

test("deleteForward lets the host binding run when the action is missing", () => {
  assert.equal(deleteForward({}), false);
  assert.equal(deleteForward({ deleteChar: "not a function" }), false);
});

test("deleteForward calls the editor's native delete action once and consumes the key", () => {
  let calls = 0;
  let receiver = null;
  const editor = {
    deleteChar() {
      calls += 1;
      receiver = this;
    },
  };

  assert.equal(deleteForward(editor), undefined);
  assert.equal(calls, 1);
  assert.equal(receiver, editor);
});

test("deleteForward keeps the key consumed when the native action throws", () => {
  let calls = 0;
  const editor = {
    deleteChar() {
      calls += 1;
      throw new Error("delete failed");
    },
  };

  let result;
  assert.doesNotThrow(() => {
    result = deleteForward(editor);
  });
  assert.equal(result, undefined);
  assert.equal(calls, 1);
});

test("moveRight lets the host binding run without a live editor", () => {
  assert.equal(moveRight(null), false);
  assert.equal(moveRight(undefined), false);
});

test("moveRight lets the host binding run when the action is missing", () => {
  assert.equal(moveRight({}), false);
  assert.equal(moveRight({ moveCursorRight: "not a function" }), false);
});

test("moveRight calls the editor's native move action once and consumes the key", () => {
  let calls = 0;
  let receiver = null;
  const editor = {
    moveCursorRight() {
      calls += 1;
      receiver = this;
    },
  };

  assert.equal(moveRight(editor), undefined);
  assert.equal(calls, 1);
  assert.equal(receiver, editor);
});

test("moveRight keeps the key consumed when the native action throws", () => {
  let calls = 0;
  const editor = {
    moveCursorRight() {
      calls += 1;
      throw new Error("move failed");
    },
  };

  let result;
  assert.doesNotThrow(() => {
    result = moveRight(editor);
  });
  assert.equal(result, undefined);
  assert.equal(calls, 1);
});

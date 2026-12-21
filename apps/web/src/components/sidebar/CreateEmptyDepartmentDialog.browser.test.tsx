import "../../index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  getProjectDepartmentsSnapshot,
  resetProjectDepartmentsForTests,
} from "~/state/departments/storage";
import { render } from "../../../test/render";
import { CreateEmptyDepartmentDialog } from "./CreateEmptyDepartmentDialog";

const PROJECT_KEY = "env-test:proj-alpha";

describe("CreateEmptyDepartmentDialog", () => {
  it("creates an empty department (0 threads, no room) with chosen icon & color and trims name", async () => {
    using stack = new DisposableStack();
    resetProjectDepartmentsForTests();
    stack.defer(() => resetProjectDepartmentsForTests());

    const onCreated = vi.fn();
    const onOpenChange = vi.fn();

    await using screen = await render(
      <CreateEmptyDepartmentDialog
        open
        onOpenChange={onOpenChange}
        projectKey={PROJECT_KEY}
        projectName="Alpha"
        onCreated={onCreated}
      />,
      { router: false },
    );

    const submitButton = page.getByTestId("empty-department-submit");
    await expect.element(submitButton).toBeDisabled();

    const nameInput = page.getByTestId("empty-department-name-input");
    await userEvent.fill(nameInput, "   ");
    await expect.element(submitButton).toBeDisabled();

    await userEvent.fill(nameInput, "  Design Ops  ");
    await expect.element(submitButton).toBeEnabled();

    const shieldBtn = document.querySelector<HTMLButtonElement>('[data-empty-dept-icon="shield"]');
    expect(shieldBtn).not.toBeNull();
    await userEvent.click(shieldBtn!);
    expect(shieldBtn?.getAttribute("aria-pressed")).toBe("true");

    const emeraldBtn = document.querySelector<HTMLButtonElement>(
      '[data-empty-dept-color="emerald"]',
    );
    expect(emeraldBtn).not.toBeNull();
    await userEvent.click(emeraldBtn!);
    expect(emeraldBtn?.getAttribute("aria-pressed")).toBe("true");

    await userEvent.click(submitButton);

    expect(onCreated).toHaveBeenCalledTimes(1);
    const created = onCreated.mock.calls[0]?.[0];
    expect(created).toMatchObject({
      projectKey: PROJECT_KEY,
      name: "Design Ops",
      icon: "shield",
      color: "emerald",
      roomId: null,
      threadKeys: [],
      collapsed: false,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(getProjectDepartmentsSnapshot()).toHaveLength(1);
    expect(screen.container).toBeDefined();
  });

  it("prefills initialName and submits on Enter", async () => {
    using stack = new DisposableStack();
    resetProjectDepartmentsForTests();
    stack.defer(() => resetProjectDepartmentsForTests());

    const onCreated = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <CreateEmptyDepartmentDialog
        open
        onOpenChange={onOpenChange}
        projectKey={PROJECT_KEY}
        projectName="Alpha"
        initialName="Research"
        onCreated={onCreated}
      />,
      { router: false },
    );

    const nameInput = page.getByTestId("empty-department-name-input");
    await expect.element(nameInput).toHaveValue("Research");
    await userEvent.click(nameInput);
    await userEvent.keyboard("{Enter}");

    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({
      name: "Research",
      roomId: null,
      threadKeys: [],
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows inline error and preserves form values when storage fails", async () => {
    using stack = new DisposableStack();
    resetProjectDepartmentsForTests();
    stack.defer(() => resetProjectDepartmentsForTests());

    const onCreated = vi.fn();
    const onOpenChange = vi.fn();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError: storage full");
    });
    stack.defer(() => setItemSpy.mockRestore());

    await using _screen = await render(
      <CreateEmptyDepartmentDialog
        open
        onOpenChange={onOpenChange}
        projectKey={PROJECT_KEY}
        projectName="Alpha"
        onCreated={onCreated}
      />,
      { router: false },
    );

    const nameInput = page.getByTestId("empty-department-name-input");
    await userEvent.fill(nameInput, "Platform");
    const compassBtn = document.querySelector<HTMLButtonElement>(
      '[data-empty-dept-icon="compass"]',
    );
    await userEvent.click(compassBtn!);

    await userEvent.click(page.getByTestId("empty-department-submit"));

    await expect.element(page.getByTestId("empty-department-error")).toBeVisible();
    await expect
      .element(page.getByTestId("empty-department-error"))
      .toHaveTextContent("QuotaExceededError: storage full");
    expect(onCreated).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await expect.element(nameInput).toHaveValue("Platform");
    expect(compassBtn?.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps dialog open with inline error and preserved input when window.localStorage getter throws SecurityError", async () => {
    using stack = new DisposableStack();
    resetProjectDepartmentsForTests();
    stack.defer(() => resetProjectDepartmentsForTests());

    const onCreated = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <CreateEmptyDepartmentDialog
        open
        onOpenChange={onOpenChange}
        projectKey={PROJECT_KEY}
        projectName="Alpha"
        onCreated={onCreated}
      />,
      { router: false },
    );

    const nameInput = page.getByTestId("empty-department-name-input");
    await userEvent.fill(nameInput, "Blocked Dept");

    const storageSpy = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    stack.defer(() => storageSpy.mockRestore());

    await userEvent.click(page.getByTestId("empty-department-submit"));

    await expect.element(page.getByTestId("empty-department-error")).toBeVisible();
    await expect
      .element(page.getByTestId("empty-department-error"))
      .toHaveTextContent("The operation is insecure.");
    expect(onCreated).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await expect.element(nameInput).toHaveValue("Blocked Dept");
    storageSpy.mockRestore();
    expect(getProjectDepartmentsSnapshot()).toEqual([]);
  });
});

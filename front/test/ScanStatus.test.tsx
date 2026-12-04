import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScanStatus } from "../src/components/ScanStatus";
import type { ScanResponse } from "../src/types";

const activeScan = {
  scanId: "scan-1",
  status: "Scanning",
} satisfies ScanResponse;

describe("ScanStatus polling hint", () => {
  it("announces two-second polling while updates are active", () => {
    render(<ScanStatus scan={activeScan} pollingPaused={false} />);

    expect(screen.getByText("Checking for updates every two seconds.")).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByText(/Automatic status updates are paused/)).not.toBeInTheDocument();
  });

  it("announces paused polling and manual Retry when updates have stopped", () => {
    render(<ScanStatus scan={activeScan} pollingPaused={true} />);

    expect(screen.getByText("Automatic status updates are paused. Use Retry to check for updates manually."))
      .toHaveAttribute("aria-live", "polite");
    expect(screen.queryByText("Checking for updates every two seconds.")).not.toBeInTheDocument();
  });
});

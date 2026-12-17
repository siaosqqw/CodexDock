cask "codexdock" do
  version "0.12.1"
  sha256 "5fd57e911508f144c68a3f85cc03bbebc54bc922f3d1213a55a7a8cc4f77779f"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: ">= :monterey"

  app "CodexDock.app"
end

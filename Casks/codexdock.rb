cask "codexdock" do
  version "0.12.9"
  sha256 "ba62c899a342ae237076495ebd1dabe989b3d1989df79a541e76d0040e21a943"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end

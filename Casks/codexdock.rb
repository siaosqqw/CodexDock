cask "codexdock" do
  version "0.12.5"
  sha256 "613ff41205f3a3c3e09b8b91f9ee40dec90b45f69ee4827fe6b4e6cff9d9b1d5"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end

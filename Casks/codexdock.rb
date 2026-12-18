cask "codexdock" do
  version "0.12.2"
  sha256 "73d4f00cc6ee8ffa12a2b5b025657a561a821f4f38620b47afd15e6c817e8dab"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end

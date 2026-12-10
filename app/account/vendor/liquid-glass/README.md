# Liquid Glass UI

The source files are copied verbatim from [bilalgursen/liquid-glass at commit bd3f621](https://github.com/bilalgursen/liquid-glass/tree/bd3f6213581817b8f376e4183882c1b5e5683b1c/src/components/liquid-glass). See [LICENSE](LICENSE).

The storefront uses the upstream GlassButton, GlassDropdownMenu and GlassCard. Visible primary actions can receive GlassLayer through React portals. Navigation, form controls and theme selectors keep their native markup and use CSS for the glass finish. Run `pnpm build:storefront-glass` from `app/account` to refresh the bundle embedded in the site HTML.

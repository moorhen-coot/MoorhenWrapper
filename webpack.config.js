const webpack = require("webpack");
const CopyWebpackPlugin = require("copy-webpack-plugin");
const MiniCssExtractPlugin = require("mini-css-extract-plugin");
const TerserPlugin = require("terser-webpack-plugin");

const path = require("path");

const paths = {
    src: path.resolve(__dirname, "src"),
    dist: path.resolve(__dirname, "dist"),
    publicAssets: path.resolve(__dirname, "node_modules", "moorhen", "public"),
};

// jsCoFE host script, left readable (not minimized):
//   src/webcoot.ts -> dist/webcoot.js, used by both host pages: webcoot.html (window.runWebCoot)
//   and webcoot_viewer.html (window.runWebCootViewer)
// Plain script (no library): it reads the `moorhen` global.
const webcootConfig = {
    name: "webcoot",
    dependencies: ["moorhen"], // after the moorhen build, whose output.clean empties dist/
    entry: {
        webcoot: path.join(paths.src, "webcoot.ts"),
    },
    target: "web",
    devtool: false,
    optimization: { minimize: false },
    cache: false,
    output: {
        filename: "[name].js",
        path: paths.dist,
    },
    module: {
        rules: [
            {
                test: /\.ts$/,
                // ES2020 keeps async/await and ?. as written, so the output reads like the source
                use: { loader: "ts-loader", options: { transpileOnly: true, compilerOptions: { target: "es2020" } } },
                exclude: /node_modules/,
            },
        ],
    },
    resolve: { extensions: [".ts", ".js"] },
};

module.exports = (env, argv) => [moorhenConfig(env, argv), webcootConfig];

const moorhenConfig = (env, argv) => {
    return {
        name: "moorhen",
        plugins: [
            new webpack.DefinePlugin({
                process: { env: {} },
            }),
            new MiniCssExtractPlugin({
                filename: "moorhen.css",
                chunkFilename: "[id].css",
                ignoreOrder: false,
            }),
            new CopyWebpackPlugin({
                patterns: [
                    {
                        from: paths.publicAssets,
                        to: paths.dist,
                        toType: "dir",
                    },
                    // jsCoFE host page, deployed to js-lib/webCoot/ alongside the bundle
                    {
                        from: path.join(paths.src, "webcoot.html"),
                        to: paths.dist,
                    },
                                        {
                        from: path.join(paths.src, "webcoot_viewer.html"),
                        to: paths.dist,
                    },
                ],
            }),
        ],
        entry: path.join(__dirname, "src", "ccp4cloud.ts"),
        target: "web",
        optimization: {
            minimize: argv.mode === "development" ? false : true,
            minimizer: [new TerserPlugin({ extractComments: false })],
        },
        cache: false,
        output: {
            clean: true,
            filename: "moorhen.js",
            path: paths.dist,
            // lazy chunks are fetched from the folder moorhen.js was loaded from, not the page: under jsCoFE the page
            // (an about:srcdoc iframe) resolves against the jsCoFE root, not js-lib/webCoot
            publicPath: "auto",
            library: "moorhen",
            libraryTarget: "umd",
            umdNamedDefine: true,
            globalObject: "this",
        },
        module: {
            rules: [
                {
                    test: /\.tsx$/,
                    use: {
                        loader: "ts-loader",
                        options: { transpileOnly: true },
                    },
                    exclude: /node_modules/,
                },
                {
                    test: /\.ts$/,
                    use: {
                        loader: "ts-loader",
                        options: { transpileOnly: true },
                    },
                    exclude: /node_modules/,
                },
                {
                    test: /\.(?:ico|gif|png|jpg|jpeg|svg|xpm)$/,
                    loader: "file-loader",
                    type: "asset/resource",
                },
                {
                    test: /\.css$/,
                    sideEffects: true,
                    use: [MiniCssExtractPlugin.loader, "css-loader"],
                },
            ],
        },
        resolve: {
            fallback: {
                fs: false,
            },
            extensions: [".ts", ".tsx", ".js"],
        },
    };
};
